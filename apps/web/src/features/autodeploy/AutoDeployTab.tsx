import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, GitBranch, Rocket, Upload } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ButtonLink,
  Card,
  Input,
  JobLog,
  ProgressBar,
  QuotaMeter,
  SectionTitle,
  Skeleton,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { uploadRaw } from '../../lib/upload';
import { AutoDeployReview } from './AutoDeployReview';
import {
  gitProblem,
  nameProblem,
  resultTab,
  type SessionListItem,
  type SessionStarted,
  type SessionStatus,
  type SessionView,
} from './autoDeployApi';

const statusLabel: Record<SessionStatus, string> = {
  staging: 'Menganalisis',
  ready: 'Siap ditinjau',
  failed: 'Gagal',
  deploying: 'Deploy berjalan',
  done: 'Selesai',
};

/**
 * Deploy Otomatis: cukup beri nama dan source (zip atau URL Git). Panel mengenali jenis proyeknya (Laravel, PHP,
 * statis, Node.js, Python), memeriksa dependensi yang perlu dipasang di VM, lalu men-deploy-nya setelah Anda
 * meninjau rencananya. Hasilnya muncul di tab Proyek biasa.
 */
export function AutoDeployTab({ vmId }: { vmId: string }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  return sessionId ? (
    <SessionPanel vmId={vmId} sessionId={sessionId} onExit={() => setSessionId(null)} />
  ) : (
    <NewSession vmId={vmId} onOpen={setSessionId} />
  );
}

function NewSession({ vmId, onOpen }: { vmId: string; onOpen: (id: string) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'zip' | 'git'>('zip');
  const [file, setFile] = useState<File | null>(null);
  const [git, setGit] = useState({ url: '', branch: 'main' });
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);

  const list = useQuery({
    queryKey: ['autodeploy-list', vmId],
    queryFn: () => api<{ items: SessionListItem[] }>(`/api/vms/${vmId}/autodeploy`),
  });
  // Kuota situs web akun (hanya untuk client). Kunci sama dengan halaman Situs Web, jadi ikut segar setelah deploy.
  const sites = useQuery({
    queryKey: ['sites', vmId],
    retry: false,
    queryFn: () => api<{ quota?: { used: number; max: number } | null }>(`/api/vms/${vmId}/sites`),
  });
  const quota = sites.data?.quota ?? null;
  const open = (list.data?.items ?? []).filter((s) => s.status !== 'done' && s.status !== 'failed');
  const discard = useMutation({
    mutationFn: (id: string) =>
      api(`/api/vms/${vmId}/autodeploy/${id}/discard`, { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['autodeploy-list', vmId] }),
    onError: (e: Error) => toast.show('error', e.message),
  });

  const nameClean = name.trim();
  const nameBad = nameProblem(nameClean);
  const zipBad =
    mode === 'zip' && file && !/\.(zip|tar\.gz|tgz|tar)$/i.test(file.name)
      ? 'Format didukung: .zip, .tar.gz, .tgz, .tar.'
      : null;
  const gitBad = mode === 'git' ? gitProblem(git.url, git.branch) : null;
  const ready = !nameBad && (mode === 'zip' ? !!file && !zipBad : !gitBad);

  const submit = async () => {
    setTouched(true);
    if (!ready) return;
    setBusy(true);
    try {
      let started: SessionStarted;
      if (mode === 'zip') {
        const q = new URLSearchParams({ name: nameClean, filename: file!.name });
        started = await uploadRaw<SessionStarted>(
          'POST',
          `/api/vms/${vmId}/autodeploy/upload?${q.toString()}`,
          file!,
          setProgress,
        );
      } else {
        started = await api<SessionStarted>(`/api/vms/${vmId}/autodeploy/git`, {
          method: 'POST',
          body: { name: nameClean, url: git.url.trim(), branch: git.branch.trim() },
        });
      }
      void qc.invalidateQueries({ queryKey: ['autodeploy-list', vmId] });
      onOpen(started.session.id);
    } catch (e) {
      toast.show('error', (e as Error).message);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-navy/10 p-2.5 text-ink" aria-hidden="true">
            <Rocket className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-lg font-semibold text-ink">Deploy Otomatis</h2>
            <p className="mt-1 text-sm text-slate-600">
              Beri nama dan source code (zip atau Git). Panel mengenali jenis proyeknya, memeriksa
              apa saja yang harus dipasang di VM (PHP, Composer, database, Node.js, Python, web
              server), lalu men-deploy-nya. Anda bisa meninjau rencananya sebelum apa pun dipasang.
            </p>
          </div>
        </div>

        {quota && (
          <QuotaMeter
            className="mt-4 max-w-sm"
            label="Situs web di akun ini"
            used={quota.used}
            max={quota.max}
            hint="Situs PHP dan statis dihitung; proyek Node.js dan Python tidak. Minta admin menaikkan batas bila penuh."
          />
        )}

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Input
            label="Nama proyek"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="toko-saya"
            error={touched && nameBad ? nameBad : undefined}
            hint="Huruf kecil, angka, dan tanda minus. Dipakai sebagai nama layanan bila proyek Node.js/Python."
            autoComplete="off"
          />
          <div>
            <p className="mb-1.5 text-sm font-medium text-slate-700">Sumber source code</p>
            <div className="inline-flex gap-1 rounded-xl bg-slate-200/60 p-1" role="group">
              {(
                [
                  ['zip', 'Unggah arsip', <Upload key="u" className="h-4 w-4" />],
                  ['git', 'Dari Git', <GitBranch key="g" className="h-4 w-4" />],
                ] as const
              ).map(([k, label, icon]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={mode === k}
                  onClick={() => setMode(k)}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-all ${mode === k ? 'bg-surface text-ink shadow-(--shadow-card)' : 'text-slate-600 hover:text-ink'}`}
                >
                  {icon}
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="mt-4">
          {mode === 'zip' ? (
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="autodeploy-file">
                Arsip source code
              </label>
              <input
                id="autodeploy-file"
                type="file"
                accept=".zip,.tar,.tgz,.gz"
                className="mt-1.5 block w-full text-sm"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              <p className="mt-1.5 text-sm text-slate-500">
                .zip, .tar.gz, .tgz, atau .tar. Folder vendor dan node_modules tidak perlu
                disertakan (dipasang ulang otomatis). Berkas .env di arsip tidak disalin.
                {file ? ` Terpilih: ${file.name} (${formatBytes(file.size)}).` : ''}
              </p>
              {(zipBad || (touched && !file)) && (
                <p role="alert" className="mt-1 text-sm text-error-fg">
                  {zipBad ?? 'Pilih arsip source code terlebih dulu.'}
                </p>
              )}
              {progress !== null && (
                <div className="mt-2">
                  <ProgressBar solid percent={progress} label="Kemajuan unggah" />
                  <p className="mt-1 text-xs text-slate-500">Mengunggah {progress}%</p>
                </div>
              )}
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
              <Input
                label="URL repositori (https)"
                value={git.url}
                onChange={(e) => setGit((g) => ({ ...g, url: e.target.value }))}
                placeholder="https://github.com/user/repo.git"
                error={touched && gitBad ? gitBad : undefined}
                hint="Hanya repositori publik tanpa kredensial. Repositori privat: unggah arsip."
              />
              <Input
                label="Branch"
                value={git.branch}
                onChange={(e) => setGit((g) => ({ ...g, branch: e.target.value }))}
              />
            </div>
          )}
        </div>

        <div className="mt-5">
          <Button loading={busy} disabled={touched && !ready} onClick={() => void submit()}>
            Analisis source
          </Button>
        </div>
      </Card>

      {list.isLoading && <Skeleton className="h-16" />}
      {open.length > 0 && (
        <Card>
          <SectionTitle>Sesi yang belum selesai</SectionTitle>
          <ul className="divide-y divide-slate-200">
            {open.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 py-2">
                <span className="font-medium text-ink">{s.name}</span>
                <Badge tone={s.status === 'ready' ? 'info' : 'neutral'} dot>
                  {statusLabel[s.status]}
                </Badge>
                {s.label && <span className="text-sm text-slate-500">{s.label}</span>}
                <span className="ml-auto flex gap-2">
                  <Button size="sm" variant="ghost" onClick={() => onOpen(s.id)}>
                    Lanjutkan
                  </Button>
                  {s.status === 'ready' && (
                    <Button
                      size="sm"
                      variant="danger-ghost"
                      loading={discard.isPending && discard.variables === s.id}
                      onClick={() => discard.mutate(s.id)}
                    >
                      Hapus
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function SessionPanel({
  vmId,
  sessionId,
  onExit,
}: {
  vmId: string;
  sessionId: string;
  onExit: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const key = ['autodeploy', vmId, sessionId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<{ session: SessionView }>(`/api/vms/${vmId}/autodeploy/${sessionId}`),
    refetchInterval: (query) => {
      const st = query.state.data?.session.status;
      return st === 'staging' || st === 'deploying' ? 1500 : false;
    },
    retry: false,
  });
  const discard = useMutation({
    mutationFn: () =>
      api(`/api/vms/${vmId}/autodeploy/${sessionId}/discard`, { method: 'POST', body: {} }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['autodeploy-list', vmId] });
      onExit();
    },
    onError: (e: Error) => toast.show('error', e.message),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  if (q.isLoading) return <Skeleton className="h-40" />;
  if (q.error || !q.data)
    return (
      <Card>
        <p role="alert" className="text-error-fg">
          {q.error?.message ??
            'Sesi deploy tidak ditemukan. Mungkin sudah kedaluwarsa atau panel dimulai ulang.'}
        </p>
        <Button className="mt-3" variant="ghost" onClick={onExit}>
          Kembali
        </Button>
      </Card>
    );

  const s = q.data.session;
  const jobId = s.status === 'staging' ? s.jobId : (s.deployJobId ?? s.jobId);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{s.name}</h2>
        <Badge
          tone={
            s.status === 'done'
              ? 'success'
              : s.status === 'failed'
                ? 'error'
                : s.status === 'ready'
                  ? 'info'
                  : 'neutral'
          }
          dot
        >
          {statusLabel[s.status]}
        </Badge>
        {(s.status === 'done' || s.status === 'failed') && (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={onExit}>
            Deploy proyek lain
          </Button>
        )}
      </div>

      {s.status === 'ready' && s.analysis ? (
        <AutoDeployReview
          vmId={vmId}
          session={s}
          discarding={discard.isPending}
          onDiscard={() => discard.mutate()}
        />
      ) : (
        <>
          {s.status === 'failed' && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
            >
              <p className="font-semibold">Gagal</p>
              <p className="mt-1">{s.error ?? 'Proses gagal. Lihat log di bawah.'}</p>
              {s.result && (
                <p className="mt-2">
                  {s.result.domain ?? s.result.name} sudah terdaftar di panel. Perbaiki lewat
                  halaman Situs Web atau Proyek, atau hapus lalu ulangi dari awal.
                </p>
              )}
            </div>
          )}
          {s.status === 'done' && (
            <Card>
              <div className="flex items-start gap-3">
                <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 text-success-fg" />
                <div className="min-w-0">
                  <p className="font-semibold text-ink">Deploy selesai</p>
                  <p className="mt-1 text-sm text-slate-600">
                    {s.analysis?.label}
                    {s.result?.domain
                      ? ` sudah berjalan di ${s.result.domain}.`
                      : s.result?.port
                        ? ` berjalan di 127.0.0.1:${s.result.port} (tanpa domain).`
                        : '.'}{' '}
                    {s.result?.main &&
                      'Karena jadi situs utama, situs ini juga terbuka lewat IP VM (http://IP-VM). '}
                    Kelola, edit .env, atau lihat lognya dari tab proyeknya.
                  </p>
                  {s.analysis && (
                    <ButtonLink
                      className="mt-3"
                      variant="secondary"
                      size="sm"
                      to={`/vms/${vmId}/websites?tab=${resultTab(s.analysis.family)}`}
                    >
                      Buka daftar proyek
                    </ButtonLink>
                  )}
                </div>
              </div>
            </Card>
          )}
          {s.status === 'staging' && (
            <p className="text-sm text-slate-600">
              Mengambil source dan membaca isinya. Ini hanya membaca; belum ada yang dipasang.
            </p>
          )}
          {jobId && (
            <Card>
              <JobLog key={jobId} vmId={vmId} jobId={jobId} onDone={refresh} />
            </Card>
          )}
        </>
      )}
    </div>
  );
}
