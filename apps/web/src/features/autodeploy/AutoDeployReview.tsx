import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Input,
  JobLog,
  SectionTitle,
  Skeleton,
  useToast,
} from '../../components';
import { selectClass } from '../../components/Input';
import { api } from '../../lib/api';
import {
  depLabel,
  depTone,
  domainProblem,
  envProblem,
  isSecretKey,
  type PlanChoices,
  type PlanResponse,
  type SessionStarted,
  type SessionView,
} from './autoDeployApi';

/** Nilai yang baru dipakai setelah berhenti berubah sesaat (menghindari satu permintaan per ketukan). */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

interface Flags {
  migrate?: boolean;
  optimize?: boolean;
  createDb?: boolean;
  buildFrontend?: boolean;
  makeDefault?: boolean;
}

/**
 * Tinjauan sebelum deploy: apa yang terdeteksi, dependensi yang sudah ada dan yang akan dipasang, serta pilihan
 * (domain, versi PHP, web server, database, variabel lingkungan). Rencana dihitung server dari kondisi VM terkini
 * setiap pilihan berubah, dan dihitung ulang sekali lagi saat Deploy ditekan.
 */
export function AutoDeployReview({
  vmId,
  session,
  onDiscard,
  discarding,
}: {
  vmId: string;
  session: SessionView;
  onDiscard: () => void;
  discarding: boolean;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const analysis = session.analysis!;
  const base = `/api/vms/${vmId}/autodeploy/${session.id}`;

  const [domain, setDomain] = useState('');
  const [phpVersion, setPhpVersion] = useState<string | undefined>();
  const [webServer, setWebServer] = useState<'nginx' | 'apache' | undefined>();
  const [flags, setFlags] = useState<Flags>({});
  const [envDraft, setEnvDraft] = useState<{ key: string; value: string }[] | null>(null);
  const [showOld, setShowOld] = useState(false);

  const domainClean = domain.trim().toLowerCase();
  const domainApplied = useDebounced(domainClean, 600);
  const domainBad = domainProblem(domainClean);
  const envRows = envDraft ?? analysis.env;
  const envBad = envProblem(envRows);

  const choices: PlanChoices = {
    domain: domainApplied === '' ? null : domainApplied,
    ...(phpVersion ? { phpVersion } : {}),
    ...(webServer ? { webServer } : {}),
    ...flags,
  };
  const planQ = useQuery({
    queryKey: ['autodeploy-plan', vmId, session.id, choices],
    queryFn: () => api<PlanResponse>(`${base}/plan`, { method: 'POST', body: choices }),
    enabled: !domainProblem(domainApplied),
    placeholderData: (prev) => prev,
    retry: false,
    gcTime: 0,
  });
  const data = planQ.data;
  const plan = data?.plan;
  const chosen = plan?.chosen;

  const start = useMutation({
    mutationFn: () =>
      api<SessionStarted>(`${base}/start`, {
        method: 'POST',
        body: {
          domain: domainClean === '' ? null : domainClean,
          ...(chosen?.phpVersion ? { phpVersion: chosen.phpVersion } : {}),
          ...(chosen?.webServer ? { webServer: chosen.webServer } : {}),
          migrate: chosen?.migrate,
          optimize: chosen?.optimize,
          createDb: chosen?.createDb,
          buildFrontend: chosen?.buildFrontend,
          ...(plan?.defaultSite?.offered
            ? { makeDefault: flags.makeDefault ?? plan.defaultSite.chosen }
            : {}),
          env: envRows
            .filter((r) => r.key.trim() !== '')
            .map((r) => ({ key: r.key.trim(), value: r.value })),
        },
      }),
    onSuccess: () => {
      toast.show('info', 'Deploy otomatis berjalan. Pantau lognya di bawah.');
      void qc.invalidateQueries({ queryKey: ['autodeploy', vmId, session.id] });
    },
    onError: (e: Error) => {
      toast.show('error', e.message);
      void qc.invalidateQueries({ queryKey: ['autodeploy', vmId, session.id] });
    },
  });

  const appFamily = analysis.family === 'node-server' || analysis.family === 'python';
  const laravel = analysis.php?.siteKind === 'laravel';
  const domainMode = plan?.domain ?? (appFamily ? 'optional' : 'required');
  const pending = domainClean !== domainApplied || planQ.isFetching;
  const blockers = plan?.blockers ?? [];
  const canStart =
    !!plan && blockers.length === 0 && !pending && !domainBad && !envBad && !start.isPending;

  const setEnv = (i: number, patch: Partial<{ key: string; value: string }>) =>
    setEnvDraft(envRows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="space-y-4">
      {session.error && session.deployJobId && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          <p className="flex items-center gap-2 font-semibold">
            <AlertTriangle aria-hidden="true" className="h-4 w-4" />
            Percobaan deploy sebelumnya gagal
          </p>
          <p className="mt-1">{session.error}</p>
          <p className="mt-1 text-red-800">
            Belum ada yang terdaftar di panel, jadi Anda bisa mengubah pilihan lalu mencoba lagi.
          </p>
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Sembunyikan log' : 'Lihat log percobaan tadi'}
          </Button>
          {showOld && (
            <div className="mt-3">
              <JobLog key={session.deployJobId} vmId={vmId} jobId={session.deployJobId} />
            </div>
          )}
        </div>
      )}

      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-ink">{analysis.label}</h2>
          <Badge tone={analysis.family === 'unknown' ? 'error' : 'success'} dot>
            {analysis.family === 'unknown' ? 'Tidak dikenali' : 'Terdeteksi'}
          </Badge>
          <span className="text-sm text-slate-500">
            {session.source.kind === 'git'
              ? `Git: ${session.source.url} (${session.source.branch})`
              : `Arsip: ${session.source.filename}`}
          </span>
        </div>
        {analysis.hints.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-slate-600">
            {analysis.hints.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <SectionTitle>Pengaturan</SectionTitle>
        {!plan && planQ.isLoading && (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        )}
        {planQ.error && (
          <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
            {planQ.error.message}
          </p>
        )}
        {plan && (
          <div className="space-y-4">
            {domainMode !== 'none' && (
              <div>
                <Input
                  label={domainMode === 'required' ? 'Domain' : 'Domain (opsional)'}
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  placeholder={data ? data.suggestedDomain : 'blog.contoh.com'}
                  error={domainBad ?? undefined}
                  hint={
                    domainMode === 'required'
                      ? 'Alamat situs ini, mis. blog.contoh.com. Belum punya domain? Pakai nama .local untuk uji lewat Preview Web.'
                      : 'Kosongkan bila aplikasi hanya dipakai di dalam VM (127.0.0.1) atau lewat Preview Web.'
                  }
                />
                {data && domainMode === 'required' && domain === '' && (
                  <Button
                    size="xs"
                    variant="subtle"
                    className="mt-1"
                    onClick={() => setDomain(data.suggestedDomain)}
                  >
                    Pakai {data.suggestedDomain}
                  </Button>
                )}
              </div>
            )}

            {analysis.family === 'php' && plan.phpChoices.length > 0 && (
              <label className="flex flex-col gap-1.5 text-sm font-medium text-slate-700">
                Versi PHP
                <select
                  className={selectClass}
                  value={chosen?.phpVersion ?? ''}
                  onChange={(e) => setPhpVersion(e.target.value)}
                >
                  {plan.phpChoices.map((c) => (
                    <option key={c.version} value={c.version}>
                      PHP {c.version}
                      {c.installed ? ' (terpasang)' : ' (akan dipasang)'}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {plan.needWebServerChoice && (
              <label className="flex flex-col gap-1.5 text-sm font-medium text-slate-700">
                Web server
                <select
                  className={selectClass}
                  value={chosen?.webServer ?? ''}
                  onChange={(e) => setWebServer(e.target.value as 'nginx' | 'apache')}
                >
                  <option value="" disabled>
                    Pilih web server
                  </option>
                  <option value="nginx">Nginx</option>
                  <option value="apache">Apache</option>
                </select>
              </label>
            )}

            {plan?.defaultSite?.offered && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={flags.makeDefault ?? plan.defaultSite.chosen}
                  onChange={(e) => setFlags((f) => ({ ...f, makeDefault: e.target.checked }))}
                />
                <span>
                  Jadikan situs utama
                  <span className="block text-xs text-slate-500">
                    Langsung terbuka juga lewat IP VM atau domain apa pun, tanpa halaman bawaan
                    &quot;Welcome to nginx&quot;. Halaman bawaan hanya dinonaktifkan, tidak dihapus.
                  </span>
                </span>
              </label>
            )}
            {plan?.defaultSite && !plan.defaultSite.offered && plan.defaultSite.note && (
              <p className="text-xs text-slate-500">{plan.defaultSite.note}</p>
            )}

            {laravel && chosen && (
              <fieldset className="space-y-1.5 rounded-xl bg-slate-50 p-4">
                <legend className="px-1 text-xs font-medium text-slate-600">
                  Setelah kode terpasang
                </legend>
                {analysis.php?.db === 'mysql' && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={flags.createDb ?? chosen.createDb}
                      onChange={(e) => setFlags((f) => ({ ...f, createDb: e.target.checked }))}
                    />
                    Buat database dan user khusus, lalu isi .env
                  </label>
                )}
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={flags.migrate ?? chosen.migrate}
                    onChange={(e) => setFlags((f) => ({ ...f, migrate: e.target.checked }))}
                  />
                  Jalankan migrasi database
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={flags.optimize ?? chosen.optimize}
                    onChange={(e) => setFlags((f) => ({ ...f, optimize: e.target.checked }))}
                  />
                  Cache konfigurasi, route, dan view
                </label>
                {analysis.php?.frontendBuild && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={flags.buildFrontend ?? chosen.buildFrontend}
                      onChange={(e) => setFlags((f) => ({ ...f, buildFrontend: e.target.checked }))}
                    />
                    Build aset frontend (npm run build)
                  </label>
                )}
              </fieldset>
            )}

            {appFamily && (
              <div>
                <p className="text-sm font-medium text-slate-700">Variabel lingkungan</p>
                <p className="mb-2 text-sm text-slate-500">
                  Disimpan di berkas .env aplikasi (izin 600), tidak dicatat di log. PORT dan
                  NODE_ENV diatur panel.
                </p>
                <div className="space-y-2">
                  {envRows.map((r, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        aria-label={`Nama variabel ${i + 1}`}
                        className="h-10 w-2/5 px-3 font-mono text-sm"
                        value={r.key}
                        onChange={(e) => setEnv(i, { key: e.target.value })}
                        placeholder="NAMA_VARIABEL"
                        autoComplete="off"
                      />
                      <input
                        aria-label={`Nilai variabel ${i + 1}`}
                        className="h-10 w-full px-3 font-mono text-sm"
                        type={isSecretKey(r.key) ? 'password' : 'text'}
                        value={r.value}
                        onChange={(e) => setEnv(i, { value: e.target.value })}
                        placeholder="nilai"
                        autoComplete="new-password"
                      />
                      <Button
                        size="sm"
                        variant="subtle"
                        aria-label={`Hapus variabel ${i + 1}`}
                        onClick={() => setEnvDraft(envRows.filter((_, j) => j !== i))}
                      >
                        <Trash2 aria-hidden="true" className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
                {envBad && (
                  <p role="alert" className="mt-2 text-sm text-error-fg">
                    {envBad}
                  </p>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="mt-2"
                  icon={<Plus />}
                  onClick={() => setEnvDraft([...envRows, { key: '', value: '' }])}
                >
                  Tambah variabel
                </Button>
              </div>
            )}
          </div>
        )}
      </Card>

      {plan && (
        <Card>
          <SectionTitle>Dependensi di VM ini{data ? ` (${data.os})` : ''}</SectionTitle>
          {plan.deps.length === 0 ? (
            <p className="text-sm text-slate-500">Tidak ada dependensi yang perlu diperiksa.</p>
          ) : (
            <ul className="divide-y divide-slate-200">
              {plan.deps.map((d) => (
                <li
                  key={d.id}
                  className="grid items-center gap-x-3 gap-y-1 py-2 sm:grid-cols-[16rem_7.5rem_1fr]"
                >
                  <span className="font-medium text-ink">{d.label}</span>
                  <span>
                    <Badge tone={depTone[d.state]} dot>
                      {depLabel[d.state]}
                    </Badge>
                  </span>
                  <span className="text-sm text-slate-500">{d.detail}</span>
                </li>
              ))}
            </ul>
          )}
          {plan.steps.length > 0 && (
            <>
              <p className="mt-4 mb-1 text-sm font-medium text-slate-700">Yang akan dikerjakan</p>
              <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
                {plan.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </>
          )}
        </Card>
      )}

      {(plan?.warnings ?? analysis.warnings).length > 0 && (
        <div
          role="status"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
        >
          <p className="font-semibold">Perhatian</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {(plan?.warnings ?? analysis.warnings).map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {blockers.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          <p className="font-semibold">Belum bisa di-deploy</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button loading={start.isPending} disabled={!canStart} onClick={() => start.mutate()}>
          Deploy sekarang
        </Button>
        <Button variant="ghost" loading={discarding} onClick={onDiscard}>
          Batalkan dan hapus
        </Button>
        {pending && plan && <span className="text-sm text-slate-500">Memeriksa rencana...</span>}
      </div>
    </div>
  );
}
