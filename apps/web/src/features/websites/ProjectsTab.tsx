import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CloudDownload, CloudUpload, ExternalLink, FileCode2, Hexagon, Plus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  JobLog,
  Modal,
  Skeleton,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import type { Job } from '../../lib/types';
import { useMe } from '../auth/AuthContext';
import { AwsCopyDialog } from '../awscopy/AwsCopyDialog';
import { AwsCopyStatus } from '../awscopy/AwsCopyStatus';
import { AwsPullDialog } from '../awscopy/AwsPullDialog';
import { useCopyStates } from '../awscopy/awsCopyApi';
import { ContextMenu, type MenuItem } from '../files/ContextMenu';
import { LogModal } from '../tasks/TasksPage';
import {
  stateLabel,
  stateTone,
  useTaskActions,
  useTaskOptions,
  useTasks,
  type Task,
} from '../tasks/tasksApi';
import { ProjectDialog, type Runtime } from './ProjectDialog';

/** Daftar dan pengelolaan proyek Node.js atau Python (service systemd + opsional reverse proxy Nginx). */
export function ProjectsTab({ runtime, vmId }: { runtime: Runtime; vmId: string }) {
  const toast = useToast();
  const nav = useNavigate();
  const tasks = useTasks(vmId);
  const options = useTaskOptions(vmId);
  const { act, del, refresh } = useTaskActions(vmId);
  const [adding, setAdding] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [logTask, setLogTask] = useState<Task | null>(null);
  const [delTask, setDelTask] = useState<Task | null>(null);
  const [delName, setDelName] = useState('');
  const [delFiles, setDelFiles] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const qc = useQueryClient();
  const isAdmin = useMe().user.role === 'admin';
  const copyStates = useCopyStates(vmId, isAdmin && runtime === 'node');
  const [awsTask, setAwsTask] = useState<Task | null>(null);
  const [awsPullTask, setAwsPullTask] = useState<Task | null>(null);

  const node = runtime === 'node';
  const Icon = node ? Hexagon : FileCode2;
  // Proyek runtime "other" (dibuat sebelum ada tab) ikut tampil di tab Node.js.
  const rows = (tasks.data?.items ?? []).filter(
    (t) => t.kind === 'app' && (t.runtime === runtime || (node && t.runtime === 'other')),
  );

  const reinstall = useMutation({
    mutationFn: (t: Task) =>
      api<Job>(`/api/vms/${vmId}/tasks/${t.id}/redeploy`, { method: 'POST', body: {} }),
    onSuccess: (j) => {
      setJobId(j.id);
      toast.show('info', 'Pemasangan ulang berjalan; pantau lognya di atas.');
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const menuFor = (t: Task): MenuItem[] => [
    {
      key: 'redeploy',
      label: t.gitUrl ? 'Pasang ulang (git pull + setup)' : 'Pasang ulang (setup)',
      onSelect: () => reinstall.mutate(t),
    },
    {
      key: 'files',
      label: 'Buka folder di File Manager',
      onSelect: () => nav(`/vms/${vmId}/files?path=${encodeURIComponent(t.workdir)}`),
    },
    {
      key: 'env',
      label: `Edit ${t.envFile}`,
      onSelect: () =>
        nav(
          `/vms/${vmId}/files?path=${encodeURIComponent(t.workdir)}&edit=${encodeURIComponent(`${t.workdir}/${t.envFile}`)}`,
        ),
    },
    { key: 'log', label: 'Lihat log', onSelect: () => setLogTask(t) },
    ...(isAdmin && node && t.domain
      ? [
          {
            key: 'aws',
            label: 'Salin ke AWS...',
            icon: <CloudUpload className="h-4 w-4" />,
            onSelect: () => setAwsTask(t),
          },
          {
            key: 'aws-pull',
            label: 'Tarik dari AWS...',
            icon: <CloudDownload className="h-4 w-4" />,
            onSelect: () => setAwsPullTask(t),
          },
        ]
      : []),
    {
      key: 'delete',
      label: 'Hapus proyek...',
      danger: true,
      separator: true,
      onSelect: () => {
        setDelName('');
        setDelFiles(false);
        setDelTask(t);
      },
    },
  ];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-slate-600">
          {node
            ? 'Aplikasi Node.js (Express, Next.js, NestJS, dll.) dijalankan sebagai service dan bisa dihubungkan ke domain lewat Nginx.'
            : 'Aplikasi Python (Flask, Django, FastAPI) dengan virtualenv, dijalankan sebagai service dan bisa dihubungkan ke domain lewat Nginx.'}
        </p>
        <Button icon={<Plus className="h-4 w-4" />} onClick={() => setAdding(true)}>
          Tambah proyek
        </Button>
      </div>

      {jobId && (
        <div className="mb-4 card p-5">
          <JobLog
            vmId={vmId}
            jobId={jobId}
            onDone={(j) => {
              if (j.kind === 'aws_copy')
                void qc.invalidateQueries({ queryKey: ['aws-copy', vmId] });
              void refresh();
            }}
          />
          <Button variant="ghost" className="mt-2" onClick={() => setJobId(null)}>
            Tutup log
          </Button>
        </div>
      )}

      <div className="card divide-y divide-slate-100 overflow-hidden">
        {tasks.isLoading && [0, 1].map((i) => <Skeleton key={i} className="m-4 h-14" />)}
        {tasks.error && (
          <p
            role="alert"
            className="m-4 rounded-xl border border-red-200 bg-red-50 p-4 text-red-900"
          >
            {tasks.error.message}
          </p>
        )}
        {rows.map((t) => (
          <div
            key={t.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4 transition-colors hover:bg-slate-50/60"
          >
            <span
              aria-hidden="true"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-navy/5 text-ink"
            >
              <Icon className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1 basis-64">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="truncate font-semibold text-ink">{t.name}</span>
                <Badge tone={stateTone(t.state)}>{stateLabel(t.state)}</Badge>
                {t.domain ? (
                  <a
                    href={`http://${t.domain}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-info-fg hover:underline"
                  >
                    {t.domain}
                    <ExternalLink aria-hidden="true" className="h-3 w-3" />
                  </a>
                ) : (
                  <Badge tone="neutral">tanpa domain</Badge>
                )}
                <Badge tone="neutral">port {t.port}</Badge>
              </div>
              <p
                className="mt-0.5 truncate font-mono text-xs text-slate-500"
                title={`${t.workdir}  ${t.command}`}
              >
                {t.workdir}
                <span className="text-slate-400"> · {t.command}</span>
              </p>
              {isAdmin && node && (
                <AwsCopyStatus
                  state={copyStates.data?.items.find((i) => i.kind === 'app' && i.id === t.id)}
                />
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => act.mutate({ task: t, action: 'restart' })}
              >
                Restart
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  act.mutate({ task: t, action: t.state === 'active' ? 'stop' : 'start' })
                }
              >
                {t.state === 'active' ? 'Stop' : 'Start'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-haspopup="menu"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: Math.max(8, r.right - 240), y: r.bottom + 4, items: menuFor(t) });
                }}
              >
                Kelola ▾
              </Button>
            </div>
          </div>
        ))}
        {tasks.data && rows.length === 0 && (
          <EmptyState
            className="m-4"
            icon={<Icon className="h-6 w-6" />}
            title={node ? 'Belum ada proyek Node.js' : 'Belum ada proyek Python'}
            description='Klik "Tambah proyek": pilih folder atau Git, atur perintah, dan proyek langsung berjalan.'
          />
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}

      {isAdmin && awsTask && (
        <AwsCopyDialog
          key={awsTask.id}
          open
          vmId={vmId}
          kind="app"
          id={awsTask.id}
          onClose={() => setAwsTask(null)}
          onStarted={(job) => setJobId(job.id)}
        />
      )}

      {isAdmin && awsPullTask && (
        <AwsPullDialog
          key={awsPullTask.id}
          open
          vmId={vmId}
          kind="app"
          id={awsPullTask.id}
          onClose={() => setAwsPullTask(null)}
          onStarted={(job) => setJobId(job.id)}
        />
      )}

      <ProjectDialog
        key={`${runtime}-${adding}`}
        runtime={runtime}
        vmId={vmId}
        nextPort={options.data?.nextPort ?? null}
        open={adding}
        onClose={() => setAdding(false)}
        onStarted={(id) => {
          setJobId(id);
          void refresh();
        }}
      />

      <Modal
        open={!!delTask}
        title={`Hapus proyek ${delTask?.name ?? ''}?`}
        onClose={() => setDelTask(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDelTask(null)}>
              Batal
            </Button>
            <Button
              variant="danger"
              disabled={delName !== delTask?.name}
              loading={del.isPending}
              onClick={() =>
                delTask &&
                del.mutate(
                  { task: delTask, deleteFiles: delFiles },
                  { onSuccess: () => setDelTask(null) },
                )
              }
            >
              Hapus
            </Button>
          </>
        }
      >
        <p>
          Service dihentikan, unit systemd
          {delTask?.domain ? ` dan konfigurasi Nginx untuk ${delTask.domain}` : ''} dihapus.
        </p>
        <label className="mt-3 flex items-start gap-2">
          <input
            type="checkbox"
            checked={delFiles}
            onChange={(e) => setDelFiles(e.target.checked)}
          />
          <span>
            Hapus juga file proyek di VM (<code>{delTask?.workdir}</code>). Tidak bisa dikembalikan.
          </span>
        </label>
        <div className="mt-4">
          <Input
            label="Ketik nama proyek untuk konfirmasi"
            value={delName}
            onChange={(e) => setDelName(e.target.value)}
            placeholder={delTask?.name}
          />
        </div>
      </Modal>

      <LogModal vmId={vmId} task={logTask} onClose={() => setLogTask(null)} />
    </div>
  );
}
