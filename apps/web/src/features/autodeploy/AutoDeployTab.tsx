import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Rocket } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ButtonAnchor,
  ButtonLink,
  Card,
  Input,
  JobLog,
  QuotaMeter,
  SectionTitle,
  Skeleton,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { uploadRaw } from '../../lib/upload';
import { AutoDeployReview } from './AutoDeployReview';
import {
  filesLink,
  nameProblem,
  resultTab,
  type ProjectView,
  type SessionListItem,
  type SessionStarted,
  type SessionStatus,
  type SessionView,
} from './autoDeployApi';
import { PortLink } from '../websites/PortLink';
import { PROJECTS_KEY, ProjectsPanel } from './ProjectsPanel';
import { initialSource, SourcePicker, sourceStatus, type SourceValue } from './SourcePicker';
import { UpdateReview } from './UpdateReview';
import { UpdateStart } from './UpdateStart';

const statusLabel = (status: SessionStatus, update: boolean): string =>
  ({
    staging: 'Menganalisis',
    ready: 'Siap ditinjau',
    failed: 'Gagal',
    deploying: update ? 'Pembaruan berjalan' : 'Deploy berjalan',
    done: 'Selesai',
  })[status];

/**
 * Deploy Otomatis: cukup beri nama dan source (zip atau URL Git). Panel mengenali jenis proyeknya (Laravel, PHP,
 * statis, Node.js, Python), memeriksa dependensi yang perlu dipasang di VM, lalu men-deploy-nya setelah Anda
 * meninjau rencananya. Proyek yang sudah ada bisa diperbarui dari sini (Perbarui) tanpa menimpa .env dan data.
 */
export function AutoDeployTab({ vmId }: { vmId: string }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [updating, setUpdating] = useState<ProjectView | null>(null);
  if (sessionId)
    return (
      <SessionPanel
        vmId={vmId}
        sessionId={sessionId}
        onExit={() => {
          setSessionId(null);
          setUpdating(null);
        }}
      />
    );
  if (updating)
    return (
      <UpdateStart
        vmId={vmId}
        project={updating}
        onOpen={setSessionId}
        onBack={() => setUpdating(null)}
      />
    );
  return <NewSession vmId={vmId} onOpen={setSessionId} onUpdate={setUpdating} />;
}

function NewSession({
  vmId,
  onOpen,
  onUpdate,
}: {
  vmId: string;
  onOpen: (id: string) => void;
  onUpdate: (p: ProjectView) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [source, setSource] = useState<SourceValue>(() => initialSource());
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
  const { ready: sourceReady } = sourceStatus(source);
  const ready = !nameBad && sourceReady;

  const submit = async () => {
    setTouched(true);
    if (!ready) return;
    setBusy(true);
    try {
      let started: SessionStarted;
      if (source.mode === 'zip') {
        const q = new URLSearchParams({ name: nameClean, filename: source.file!.name });
        started = await uploadRaw<SessionStarted>(
          'POST',
          `/api/vms/${vmId}/autodeploy/upload?${q.toString()}`,
          source.file!,
          setProgress,
        );
      } else {
        started = await api<SessionStarted>(`/api/vms/${vmId}/autodeploy/git`, {
          method: 'POST',
          body: {
            name: nameClean,
            url: source.git.url.trim(),
            branch: source.git.branch.trim(),
          },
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
      <ProjectsPanel vmId={vmId} onUpdate={onUpdate} onOpen={onOpen} />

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

        <div className="mt-5 max-w-md" data-tour="auto-name">
          <Input
            label="Nama proyek"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="toko-saya"
            error={touched && nameBad ? nameBad : undefined}
            hint="Huruf kecil, angka, dan tanda minus. Dipakai sebagai nama layanan bila proyek Node.js/Python."
            autoComplete="off"
          />
        </div>

        <div className="mt-4" data-tour="auto-source">
          <SourcePicker value={source} onChange={setSource} touched={touched} progress={progress} />
        </div>

        <div className="mt-5 w-fit" data-tour="auto-analyze">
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
                {s.update && <Badge tone="neutral">Pembaruan</Badge>}
                <Badge tone={s.status === 'ready' ? 'info' : 'neutral'} dot>
                  {statusLabel(s.status, !!s.update)}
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
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    // Pembaruan mengubah "diperbarui terakhir" dan daftar berkas yang dilindungi pada proyek.
    void qc.invalidateQueries({ queryKey: PROJECTS_KEY(vmId) });
  };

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
  const target = s.target ?? null;
  const jobId = s.status === 'staging' ? s.jobId : (s.deployJobId ?? s.jobId);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">
          {target ? `Perbarui ${target.name}` : s.name}
        </h2>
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
          {statusLabel(s.status, !!target)}
        </Badge>
        {(s.status === 'done' || s.status === 'failed') && (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={onExit}>
            {target ? 'Kembali ke daftar proyek' : 'Deploy proyek lain'}
          </Button>
        )}
      </div>

      {s.status === 'ready' && s.analysis ? (
        target ? (
          <UpdateReview
            vmId={vmId}
            session={s}
            discarding={discard.isPending}
            onDiscard={() => discard.mutate()}
          />
        ) : (
          <AutoDeployReview
            vmId={vmId}
            session={s}
            discarding={discard.isPending}
            onDiscard={() => discard.mutate()}
          />
        )
      ) : (
        <>
          {s.status === 'failed' && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
            >
              <p className="font-semibold">Gagal</p>
              <p className="mt-1">{s.error ?? 'Proses gagal. Lihat log di bawah.'}</p>
              {target ? (
                <p className="mt-2">
                  Proyek {target.name} belum diubah sama sekali. Perbaiki penyebabnya (mis. URL atau
                  arsip), lalu ulangi dari daftar proyek.
                </p>
              ) : (
                s.result && (
                  <p className="mt-2">
                    {s.result.domain ?? s.result.name} sudah terdaftar di panel. Perbaiki lewat
                    halaman Situs Web atau Proyek, atau hapus lalu ulangi dari awal.
                  </p>
                )
              )}
            </div>
          )}
          {s.status === 'done' && target && (
            <Card>
              <div className="flex items-start gap-3">
                <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 text-success-fg" />
                <div className="min-w-0">
                  <p className="font-semibold text-ink">Pembaruan selesai</p>
                  <p className="mt-1 text-sm text-slate-600">
                    {target.name} sekarang memakai versi baru
                    {s.analysis ? `: ${s.analysis.label}` : ''}. Buka situsnya dan periksa hasilnya.
                    Ada yang kurang? Edit berkasnya langsung di File Manager, atau jalankan Perbarui
                    lagi dengan versi yang diperbaiki.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {s.result?.domain && (
                      <ButtonAnchor
                        size="sm"
                        variant="secondary"
                        href={`http://${s.result.domain}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Buka situs
                      </ButtonAnchor>
                    )}
                    <ButtonLink size="sm" variant="ghost" to={filesLink(vmId, target.path)}>
                      Buka folder di File Manager
                    </ButtonLink>
                    {target.envPath && (
                      <ButtonLink
                        size="sm"
                        variant="ghost"
                        to={filesLink(vmId, target.path, target.envPath)}
                      >
                        Edit .env
                      </ButtonLink>
                    )}
                  </div>
                </div>
              </div>
            </Card>
          )}
          {s.status === 'done' && !target && (
            <Card>
              <div className="flex items-start gap-3">
                <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 text-success-fg" />
                <div className="min-w-0">
                  <p className="font-semibold text-ink">Deploy selesai</p>
                  <p className="mt-1 text-sm text-slate-600">
                    {s.analysis?.label}
                    {s.result?.domain
                      ? ` sudah berjalan di ${s.result.domain}.`
                      : s.result?.accessPort
                        ? ' sudah berjalan.'
                        : s.result?.port
                          ? ` berjalan di 127.0.0.1:${s.result.port} (tanpa domain).`
                          : '.'}{' '}
                    {s.result?.main &&
                      'Karena jadi situs utama, situs ini juga terbuka lewat IP VM (http://IP-VM). '}
                    Kelola, edit .env, atau lihat lognya dari tab proyeknya. Versi barunya nanti
                    bisa dipasang lewat tombol Perbarui di daftar proyek.
                  </p>
                  {s.result?.accessPort && (
                    <div className="mt-3 rounded-xl bg-slate-50 p-3 text-sm text-slate-700">
                      <p>
                        Buka langsung: <PortLink vmId={vmId} port={s.result.accessPort} />
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Di Nginx Proxy Manager, arahkan domain ke IP VM ini dengan port{' '}
                        {s.result.accessPort}. Tidak bisa dibuka? Cek firewall VM:{' '}
                        <code className="font-mono">ufw allow {s.result.accessPort}/tcp</code>
                      </p>
                    </div>
                  )}
                  {s.result?.warning && (
                    <p
                      role="alert"
                      className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
                    >
                      {s.result.warning}
                    </p>
                  )}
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
              {target
                ? 'Mengambil versi baru dan membaca isinya. Ini hanya membaca; proyek Anda belum diubah.'
                : 'Mengambil source dan membaca isinya. Ini hanya membaca; belum ada yang dipasang.'}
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
