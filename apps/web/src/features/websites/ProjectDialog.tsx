import { useMutation } from '@tanstack/react-query';
import { Plus, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Badge, Button, Input, Modal, useToast } from '../../components';
import { api } from '../../lib/api';
import type { Job } from '../../lib/types';
import {
  checkEnvVars,
  detectNodeFramework,
  detectPyFramework,
  installCommand,
  MODULE_RE,
  NODE_PRESETS,
  nodePlan,
  nodePreset,
  PY_PRESETS,
  pythonPlan,
  slugFromPath,
  type EnvVar,
  type NodeFramework,
  type PackageManager,
  type PyFramework,
  type PythonWay,
} from './projectCommands';

export type Runtime = 'node' | 'python';

interface Inspect {
  exists: boolean;
  path?: string;
  kind?: 'node' | 'python' | 'unknown';
  hasNodeModules?: boolean;
  hasLockfile?: boolean;
  node?: {
    name: string | null;
    scripts: Record<string, string>;
    packageManager: PackageManager;
    frameworks: string[];
    suggestedScript: string | null;
    needsBuild: boolean;
  } | null;
  python?: {
    requirements: boolean;
    pyproject: boolean;
    venv: string | null;
    entries: string[];
    frameworks: string[];
    wsgiModule?: string | null;
    hasManage?: boolean;
  };
}

type EnvMode = 'none' | 'vars' | 'file';
const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const select = 'h-10 w-full px-3';

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-200 p-4">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {hint && <p className="mt-0.5 text-xs text-slate-500">{hint}</p>}
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

/**
 * Form "Tambah proyek" Node.js atau Python. Folder proyek bisa dibaca dulu ("Periksa folder") agar package manager,
 * script, dan berkas Python terisi otomatis. Semua perintah ditampilkan di Ringkasan sebelum dijalankan.
 */
export function ProjectDialog({
  runtime,
  vmId,
  nextPort,
  open,
  onClose,
  onStarted,
}: {
  runtime: Runtime;
  vmId: string;
  nextPort: number | null;
  open: boolean;
  onClose: () => void;
  onStarted: (jobId: string) => void;
}) {
  const toast = useToast();
  const node = runtime === 'node';

  const [source, setSource] = useState<'folder' | 'git'>('folder');
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [pathTouched, setPathTouched] = useState(false);
  const [gitUrl, setGitUrl] = useState('');
  const [gitBranch, setGitBranch] = useState('main');
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState('');
  const [info, setInfo] = useState<Inspect | null>(null);

  // Node
  const [pm, setPm] = useState<PackageManager>('npm');
  const [installDeps, setInstallDeps] = useState(true);
  const [buildScript, setBuildScript] = useState('');
  const [startMode, setStartMode] = useState<'script' | 'custom'>('script');
  const [startScript, setStartScript] = useState('start');
  const [customCmd, setCustomCmd] = useState('');

  // Python
  const [venv, setVenv] = useState(true);
  const [requirements, setRequirements] = useState('requirements.txt');
  const [way, setWay] = useState<PythonWay>('gunicorn');
  const [moduleName, setModuleName] = useState('app:app');
  const [workers, setWorkers] = useState('2');

  // Preset framework
  const [fw, setFw] = useState<NodeFramework | PyFramework | null>(null);
  const [spaDir, setSpaDir] = useState('');
  const [djMigrate, setDjMigrate] = useState(true);
  const [djStatic, setDjStatic] = useState(false);

  // Variabel lingkungan
  const [envMode, setEnvMode] = useState<EnvMode>('none');
  const [vars, setVars] = useState<EnvVar[]>([{ key: '', value: '' }]);
  const [envFile, setEnvFile] = useState('.env');

  const effectivePath = path || (name ? `/var/www/${name}` : '');
  const scripts = useMemo(() => Object.keys(info?.node?.scripts ?? {}), [info]);

  /** Terapkan isian bawaan sebuah framework (dipanggil saat dipilih atau terdeteksi). */
  const pick = (id: NodeFramework | PyFramework, r: Inspect | null) => {
    setFw(id);
    if (node) {
      const s = nodePreset(id as NodeFramework, {
        scripts: Object.keys(r?.node?.scripts ?? {}),
        frameworks: r?.node?.frameworks ?? [],
        hasNodeModules: !!r?.hasNodeModules,
      });
      setInstallDeps(s.installDeps);
      setBuildScript(s.buildScript);
      setStartMode(s.startMode);
      if (id !== 'other' || !r?.node) setStartScript(s.startScript);
      setSpaDir(s.spaDir);
      return;
    }
    const entry = r?.python?.entries.find((e) => e === 'app.py' || e === 'main.py');
    setVenv(true);
    if (!requirements && r?.python?.requirements) setRequirements('requirements.txt');
    if (id === 'django') {
      setWay('gunicorn');
      setModuleName(r?.python?.wsgiModule ?? 'config.wsgi:application');
      setDjMigrate(true);
      setDjStatic(false);
    } else if (id === 'flask') {
      setWay('gunicorn');
      setModuleName(entry ? `${entry.replace('.py', '')}:app` : 'app:app');
    } else if (id === 'fastapi') {
      setWay('uvicorn');
      setModuleName(entry ? `${entry.replace('.py', '')}:app` : 'main:app');
    }
  };

  const inspect = useMutation({
    mutationFn: () =>
      api<Inspect>(`/api/vms/${vmId}/tasks/inspect`, {
        method: 'POST',
        body: { path: effectivePath },
      }),
    onSuccess: (r) => {
      setInfo(r);
      if (!r.exists) {
        toast.show(
          'info',
          'Folder belum ada di VM. Tidak masalah: folder dibuat saat proyek dibuat (unggah kode lewat File Manager atau pakai Git).',
        );
        return;
      }
      if (node && r.node) {
        setPm(r.node.packageManager);
        setInstallDeps(!r.hasNodeModules);
        setBuildScript(r.node.needsBuild ? 'build' : '');
        const s = r.node.suggestedScript ?? Object.keys(r.node.scripts)[0] ?? 'start';
        setStartScript(s);
        setStartMode('script');
        if (!name && r.node.name) {
          const n = slugFromPath(`/${r.node.name.replace(/^@[^/]+\//, '')}`);
          if (n) setName(n);
        }
        const d = detectNodeFramework(r.node.frameworks);
        if (d) pick(d, r);
        toast.show(
          'success',
          `Terbaca: ${r.node.frameworks.join(', ') || 'proyek Node'}, package manager ${r.node.packageManager}.`,
        );
      } else if (!node && r.python) {
        setVenv(r.python.venv === null || r.python.venv === 'venv');
        setRequirements(r.python.requirements ? 'requirements.txt' : '');
        const fw = r.python.frameworks;
        if (fw.includes('fastapi')) setWay('uvicorn');
        else if (fw.some((f) => ['flask', 'django', 'gunicorn'].includes(f))) setWay('gunicorn');
        else setWay('command');
        const main = r.python.entries.find((e) => e === 'app.py' || e === 'main.py');
        if (main) setModuleName(`${main.replace('.py', '')}:app`);
        const d = detectPyFramework(fw);
        if (d) pick(d, r);
        toast.show(
          'success',
          fw.length
            ? `Terbaca: ${fw.join(', ')}.`
            : 'Folder terbaca. Pilih cara menjalankan di bawah.',
        );
      } else {
        toast.show(
          'warning',
          node
            ? 'package.json tidak ditemukan di folder itu. Isi perintah sendiri.'
            : 'Berkas Python tidak dikenali. Isi perintah sendiri.',
        );
      }
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  // --- rencana perintah ---
  const plan = useMemo(() => {
    if (node) {
      return nodePlan({
        pm,
        hasLock: !!info?.hasLockfile,
        s: { installDeps, buildScript, startMode, startScript, spaDir },
        customCommand: customCmd,
      });
    }
    return pythonPlan({
      way,
      venv,
      requirements: requirements,
      module: moduleName,
      workers: Number(workers),
      customCommand: customCmd,
      ...(fw === 'django' ? { django: { migrate: djMigrate, collectstatic: djStatic } } : {}),
    });
  }, [
    node,
    installDeps,
    pm,
    info,
    buildScript,
    startMode,
    startScript,
    customCmd,
    way,
    venv,
    requirements,
    moduleName,
    workers,
    spaDir,
    fw,
    djMigrate,
    djStatic,
  ]);

  const env = checkEnvVars(envMode === 'vars' ? vars : []);
  const fileOk =
    envMode !== 'file' ||
    (/^(?:\.env[A-Za-z0-9._-]*|[A-Za-z0-9][A-Za-z0-9._/-]{0,98})$/.test(envFile) &&
      !envFile.includes('..'));
  const problems: string[] = [];
  if (!NAME_RE.test(name))
    problems.push(
      'Nama proyek: huruf kecil, angka, dan tanda hubung (2-31 karakter, diawali huruf).',
    );
  if (domain && !DOMAIN_RE.test(domain))
    problems.push('Domain tidak valid (contoh: app.contoh.com).');
  if (
    source === 'git' &&
    !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~/-]+$/i.test(gitUrl.trim())
  )
    problems.push('URL Git harus https:// tanpa kredensial (repositori publik).');
  if (
    !/^\/(?:var\/www|srv)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*){0,3}$/.test(
      effectivePath,
    )
  )
    problems.push('Folder proyek harus di /var/www/... atau /srv/... (tanpa "..").');
  if (plan.problem) problems.push(plan.problem);
  if (env.problem) problems.push(env.problem);
  if (!fileOk)
    problems.push('Berkas environment: path relatif tanpa "..", mis. .env atau config/app.env.');
  if (!node && !plan.problem && way !== 'command' && !MODULE_RE.test(moduleName))
    problems.push('Modul tidak valid.');

  const create = useMutation({
    mutationFn: () =>
      api<{ job: Job }>(`/api/vms/${vmId}/tasks`, {
        method: 'POST',
        body: {
          kind: 'app',
          name,
          runtime,
          ...(domain ? { domain } : {}),
          path: effectivePath,
          command: plan.command,
          ...(plan.setup.length ? { setupCommands: plan.setup } : {}),
          ...(!node ? { createVenv: venv } : {}),
          ...(envMode === 'vars' && env.vars.length ? { envVars: env.vars, envFile: '.env' } : {}),
          ...(envMode === 'file' ? { envFile } : {}),
          ...(source === 'git' ? { gitUrl: gitUrl.trim(), gitBranch } : {}),
          ...(port ? { port: Number(port) } : {}),
        },
      }),
    onSuccess: (r) => {
      onStarted(r.job.id);
      onClose();
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const onName = (v: string) => {
    const n = v.toLowerCase();
    setName(n);
    if (!pathTouched) setPath(n ? `/var/www/${n}` : '');
  };

  return (
    <Modal
      open={open}
      xl
      title={node ? 'Tambah proyek Node.js' : 'Tambah proyek Python'}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button
            disabled={problems.length > 0}
            loading={create.isPending}
            onClick={() => create.mutate()}
          >
            Buat dan jalankan
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Section
          title="Jenis aplikasi"
          hint="Pilih framework: kolom di bawah terisi otomatis. Dengan Periksa folder, jenisnya terdeteksi sendiri."
        >
          <div className="grid gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Jenis aplikasi">
            {(node ? NODE_PRESETS : PY_PRESETS).map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={fw === p.id}
                onClick={() => pick(p.id, info)}
                className={`rounded-xl border px-3 py-2 text-left text-sm transition-colors ${
                  fw === p.id
                    ? 'border-navy bg-navy/5 font-semibold text-ink'
                    : 'border-slate-200 text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fw && (
            <p className="text-xs text-slate-600">
              {(node ? NODE_PRESETS : PY_PRESETS).find((p) => p.id === fw)?.hint}
            </p>
          )}
          {node && spaDir && (
            <Input
              label="Folder hasil build"
              hint="Vite/Vue CLI: dist. Create React App: build. Disajikan dengan 'serve' (dipasang di folder proyek)."
              value={spaDir}
              onChange={(e) => setSpaDir(e.target.value.trim())}
            />
          )}
          {!node && fw === 'django' && (
            <div className="flex flex-col gap-1.5 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={djMigrate}
                  onChange={(e) => setDjMigrate(e.target.checked)}
                />
                Jalankan migrasi database (manage.py migrate)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={djStatic}
                  onChange={(e) => setDjStatic(e.target.checked)}
                />
                Kumpulkan file statis (collectstatic), aktifkan bila STATIC_ROOT sudah diatur
              </label>
            </div>
          )}
        </Section>

        <Section title="Sumber kode">
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="src"
                checked={source === 'folder'}
                onChange={() => setSource('folder')}
              />
              Folder di VM (kode sudah ada atau diunggah nanti)
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="src"
                checked={source === 'git'}
                onChange={() => setSource('git')}
              />
              Clone dari Git
            </label>
          </div>
          {source === 'git' && (
            <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
              <Input
                label="URL Git (https, publik)"
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/user/repo.git"
              />
              <Input
                label="Branch"
                value={gitBranch}
                onChange={(e) => setGitBranch(e.target.value)}
              />
            </div>
          )}
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <Input
                label="Folder proyek"
                hint={
                  source === 'git'
                    ? 'Folder harus belum ada; Git membuatnya saat clone.'
                    : 'Dibuat otomatis bila belum ada.'
                }
                value={effectivePath}
                onChange={(e) => {
                  setPathTouched(true);
                  setPath(e.target.value);
                  setInfo(null);
                }}
                placeholder="/var/www/nama-proyek"
              />
            </div>
            {source === 'folder' && (
              <Button
                variant="ghost"
                icon={<Search className="h-4 w-4" />}
                loading={inspect.isPending}
                disabled={!effectivePath}
                onClick={() => inspect.mutate()}
              >
                Periksa folder
              </Button>
            )}
          </div>
          {info?.exists && (
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
              Terbaca:
              {node && info.node && (
                <>
                  <Badge tone="info">{info.node.packageManager}</Badge>
                  {info.node.frameworks.map((f) => (
                    <Badge key={f} tone="neutral">
                      {f}
                    </Badge>
                  ))}
                  {info.node.needsBuild && <Badge tone="warning">perlu build</Badge>}
                </>
              )}
              {!node && info.python && (
                <>
                  {info.python.requirements && <Badge tone="info">requirements.txt</Badge>}
                  {info.python.venv && <Badge tone="info">{info.python.venv}</Badge>}
                  {info.python.frameworks.map((f) => (
                    <Badge key={f} tone="neutral">
                      {f}
                    </Badge>
                  ))}
                </>
              )}
            </p>
          )}
        </Section>

        <Section title="Identitas dan alamat">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Nama proyek"
              hint="Huruf kecil, angka, tanda hubung. Contoh: toko-online"
              value={name}
              onChange={(e) => onName(e.target.value)}
            />
            <Input
              label="Domain (opsional)"
              hint="Kosongkan bila tidak perlu domain publik; app tetap jalan di 127.0.0.1."
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase())}
              placeholder="app.contoh.com"
            />
          </div>
          <details className="text-sm">
            <summary className="cursor-pointer text-slate-600">Pengaturan lanjutan</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Input
                label="Port"
                hint={`Kosong = otomatis (${nextPort ?? '-'}). Rentang 3001-3999; diteruskan lewat variabel PORT.`}
                value={port}
                onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
              />
              <div>
                <p className="text-sm font-medium text-slate-700">Dijalankan sebagai</p>
                <p className="mt-2 text-sm text-slate-600">www-data (tanpa hak root)</p>
              </div>
            </div>
          </details>
        </Section>

        {node ? (
          <Section
            title="Node.js"
            hint="Versi Node mengikuti paket di VM (menu Aplikasi, Node.js + npm)."
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="pm" className="text-sm font-medium text-slate-700">
                  Package manager
                </label>
                <select
                  id="pm"
                  className={`${select} mt-1.5`}
                  value={pm}
                  onChange={(e) => setPm(e.target.value as PackageManager)}
                >
                  <option value="npm">npm</option>
                  <option value="yarn">yarn (harus sudah terpasang)</option>
                  <option value="pnpm">pnpm (harus sudah terpasang)</option>
                </select>
              </div>
              <label className="mt-7 flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={installDeps}
                  onChange={(e) => setInstallDeps(e.target.checked)}
                />
                Pasang dependensi ({installCommand(pm, !!info?.hasLockfile)})
              </label>
            </div>
            <div>
              <label htmlFor="build" className="text-sm font-medium text-slate-700">
                Script build (opsional)
              </label>
              {scripts.length > 0 ? (
                <select
                  id="build"
                  className={`${select} mt-1.5`}
                  value={buildScript}
                  onChange={(e) => setBuildScript(e.target.value)}
                >
                  <option value="">Tanpa build</option>
                  {scripts.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="build"
                  className={`${select} mt-1.5`}
                  placeholder="mis. build (kosong = tanpa build)"
                  value={buildScript}
                  onChange={(e) => setBuildScript(e.target.value)}
                />
              )}
            </div>
            {spaDir && (
              <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                Situs statis: setelah build, folder <code>{spaDir}</code> langsung disajikan. Tidak
                perlu perintah menjalankan.
              </p>
            )}
            <fieldset hidden={!!spaDir} className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium text-slate-700">
                Perintah menjalankan
              </legend>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="start"
                    checked={startMode === 'script'}
                    onChange={() => setStartMode('script')}
                  />
                  Dari script package.json
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="start"
                    checked={startMode === 'custom'}
                    onChange={() => setStartMode('custom')}
                  />
                  Perintah sendiri
                </label>
              </div>
              {startMode === 'script' ? (
                scripts.length > 0 ? (
                  <select
                    aria-label="Script start"
                    className={select}
                    value={startScript}
                    onChange={(e) => setStartScript(e.target.value)}
                  >
                    {scripts.map((s) => (
                      <option key={s} value={s}>
                        {s} ({info?.node?.scripts[s]})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    aria-label="Script start"
                    className={select}
                    value={startScript}
                    onChange={(e) => setStartScript(e.target.value)}
                    placeholder="start"
                  />
                )
              ) : (
                <Input
                  label="Perintah"
                  hint="Contoh: node server.js. Tanpa tanda kutip, $, ;, |, &."
                  value={customCmd}
                  onChange={(e) => setCustomCmd(e.target.value)}
                />
              )}
              <p className="text-xs text-slate-500">
                Aplikasi harus mendengarkan di port dari variabel PORT (process.env.PORT).
              </p>
            </fieldset>
          </Section>
        ) : (
          <Section
            title="Python"
            hint="Virtualenv dibuat di folder proyek (venv) dan dijalankan sebagai www-data."
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={venv} onChange={(e) => setVenv(e.target.checked)} />
                Buat virtualenv (folder venv)
              </label>
              <Input
                label="File dependensi (opsional)"
                hint="Dipasang dengan pip di virtualenv."
                value={requirements}
                onChange={(e) => setRequirements(e.target.value)}
                placeholder="requirements.txt"
              />
            </div>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium text-slate-700">Cara menjalankan</legend>
              <div className="flex flex-wrap gap-4">
                {(
                  [
                    ['gunicorn', 'Gunicorn (Flask, Django)'],
                    ['uvicorn', 'Uvicorn (FastAPI, ASGI)'],
                    ['command', 'Perintah sendiri'],
                  ] as const
                ).map(([k, l]) => (
                  <label key={k} className="flex items-center gap-2">
                    <input type="radio" name="way" checked={way === k} onChange={() => setWay(k)} />
                    {l}
                  </label>
                ))}
              </div>
              {way === 'command' ? (
                <Input
                  label="Perintah"
                  hint="Contoh: ./venv/bin/python app.py. Pakai {PORT} untuk nomor port."
                  value={customCmd}
                  onChange={(e) => setCustomCmd(e.target.value)}
                />
              ) : (
                <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
                  <Input
                    label="Modul (nama:objek)"
                    hint="Flask: app:app. Django: namaproject.wsgi:application. FastAPI: main:app."
                    value={moduleName}
                    onChange={(e) => setModuleName(e.target.value)}
                  />
                  {way === 'gunicorn' && (
                    <Input
                      label="Worker"
                      type="number"
                      min={1}
                      max={16}
                      value={workers}
                      onChange={(e) => setWorkers(e.target.value)}
                    />
                  )}
                </div>
              )}
            </fieldset>
          </Section>
        )}

        <Section
          title="Variabel lingkungan"
          hint="Disimpan di berkas di VM (izin 600), bukan di database panel."
        >
          <div className="flex flex-wrap gap-4">
            {(
              [
                ['none', 'Tidak ada'],
                ['vars', 'Isi variabel'],
                ['file', 'Muat dari berkas'],
              ] as const
            ).map(([k, l]) => (
              <label key={k} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="env"
                  checked={envMode === k}
                  onChange={() => setEnvMode(k)}
                />
                {l}
              </label>
            ))}
          </div>
          {envMode === 'vars' && (
            <div className="flex flex-col gap-2">
              {vars.map((v, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    aria-label={`Nama variabel ${i + 1}`}
                    placeholder="NAMA"
                    value={v.key}
                    onChange={(e) =>
                      setVars((a) => a.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))
                    }
                    className="h-10 w-2/5 px-3 font-mono text-xs"
                  />
                  <input
                    aria-label={`Nilai variabel ${i + 1}`}
                    placeholder="nilai"
                    value={v.value}
                    onChange={(e) =>
                      setVars((a) =>
                        a.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)),
                      )
                    }
                    className="h-10 min-w-0 flex-1 px-3 font-mono text-xs"
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Hapus variabel ${i + 1}`}
                    icon={<Trash2 className="h-4 w-4" />}
                    onClick={() =>
                      setVars((a) =>
                        a.length > 1 ? a.filter((_, j) => j !== i) : [{ key: '', value: '' }],
                      )
                    }
                  />
                </div>
              ))}
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="h-4 w-4" />}
                  disabled={vars.length >= 50}
                  onClick={() => setVars((a) => [...a, { key: '', value: '' }])}
                >
                  Tambah variabel
                </Button>
              </div>
              <p className="text-xs text-slate-500">
                Ditulis ke <code>.env</code> di folder proyek (menimpa berkas itu bila sudah ada).
              </p>
            </div>
          )}
          {envMode === 'file' && (
            <Input
              label="Path berkas (relatif terhadap folder proyek)"
              hint="Berkas ini dimuat saat service berjalan. Ubah isinya lewat File Manager lalu Restart."
              value={envFile}
              onChange={(e) => setEnvFile(e.target.value)}
            />
          )}
        </Section>

        <section className="palette-light rounded-xl bg-slate-900 p-4 text-xs text-slate-100">
          <h3 className="mb-2 text-sm font-semibold text-white">Ringkasan yang akan dijalankan</h3>
          <ol className="list-decimal space-y-1 pl-5 font-mono">
            <li>
              {source === 'git'
                ? `git clone ${gitUrl || '<url>'} ${effectivePath || '<folder>'}`
                : `mkdir -p ${effectivePath || '<folder>'}`}
            </li>
            {!node && venv && <li>python3 -m venv venv</li>}
            {envMode === 'vars' && env.vars.length > 0 && (
              <li>tulis {env.vars.length} variabel ke .env (izin 600)</li>
            )}
            {plan.setup.map((c) => (
              <li key={c}>{c}</li>
            ))}
            <li>
              service systemd:{' '}
              {plan.command
                ? plan.command.replace('{PORT}', String(port || nextPort || '<port>'))
                : '<perintah menjalankan>'}
            </li>
            {domain && (
              <li>
                Nginx reverse proxy: {domain} → 127.0.0.1:{port || nextPort || '<port>'}
              </li>
            )}
          </ol>
        </section>
        {problems.length > 0 && name && (
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-800">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
