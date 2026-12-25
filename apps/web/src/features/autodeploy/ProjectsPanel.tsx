import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ExternalLink,
  FileCode2,
  FileCog,
  FolderOpen,
  Globe,
  GitBranch,
  Hexagon,
  Settings2,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  Badge,
  Button,
  RowActions,
  SectionTitle,
  Skeleton,
  useToast,
  type MenuAction,
} from '../../components';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { PortLink } from '../websites/PortLink';
import { filesLink, projectTab, type ProjectView, type SessionStarted } from './autoDeployApi';

export const PROJECTS_KEY = (vmId: string) => ['autodeploy-projects', vmId] as const;

const gitLabel = (url: string): string => url.replace(/^https:\/\//, '').replace(/\.git$/, '');

/**
 * "Proyek di VM ini": semua situs dan aplikasi yang sudah di-deploy, masing-masing dengan tombol Perbarui dan jalan
 * pintas untuk mengedit (File Manager, .env). Tidak menampilkan apa pun bila VM belum punya proyek.
 */
export function ProjectsPanel({
  vmId,
  onUpdate,
  onOpen,
}: {
  vmId: string;
  /** Buka formulir pembaruan untuk proyek ini. */
  onUpdate: (p: ProjectView) => void;
  /** Buka sesi yang baru dibuat (jalan pintas pembaruan dari Git). */
  onOpen: (sessionId: string) => void;
}) {
  const nav = useNavigate();
  const toast = useToast();
  const q = useQuery({
    queryKey: PROJECTS_KEY(vmId),
    queryFn: () => api<{ items: ProjectView[] }>(`/api/vms/${vmId}/autodeploy/projects`),
  });

  // Jalan pintas: tarik versi terbaru dari Git yang sudah tersimpan (URL dan branch dipakai ulang).
  const pull = useMutation({
    mutationFn: (p: ProjectView) =>
      api<SessionStarted>(`/api/vms/${vmId}/autodeploy/projects/${p.ref}/git`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (started) => onOpen(started.session.id),
    onError: (e: Error) => toast.show('error', e.message),
  });

  const items = q.data?.items ?? [];
  if (q.isLoading)
    return (
      <div className="card p-5" aria-busy="true">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-4 h-14" />
      </div>
    );
  if (q.error)
    return (
      <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
        Daftar proyek belum bisa dimuat: {q.error.message} Muat ulang halaman, atau deploy proyek
        baru di bawah.
      </p>
    );
  if (items.length === 0) return null;

  const menuFor = (p: ProjectView): MenuAction[] => [
    {
      key: 'git',
      label: p.git ? `Perbarui dari Git (${p.git.branch})` : 'Perbarui dari Git',
      icon: <GitBranch />,
      hidden: !p.git,
      disabled: pull.isPending,
      onSelect: () => pull.mutate(p),
    },
    {
      key: 'files',
      label: 'Buka folder di File Manager',
      icon: <FolderOpen />,
      onSelect: () => nav(filesLink(vmId, p.path)),
    },
    {
      key: 'env',
      label: 'Edit .env',
      icon: <FileCog />,
      hidden: !p.envPath,
      onSelect: () => nav(filesLink(vmId, p.path, p.envPath)),
    },
    {
      key: 'manage',
      label: 'Pengaturan proyek (domain, versi, hapus)',
      icon: <Settings2 />,
      separator: true,
      onSelect: () => nav(`/vms/${vmId}/websites?tab=${projectTab(p.family)}`),
    },
  ];

  return (
    <section aria-labelledby="projects-title" className="card overflow-hidden">
      <div className="px-5 pt-5">
        <SectionTitle>
          <span id="projects-title">Proyek di VM ini</span>
        </SectionTitle>
        <p className="-mt-1 mb-3 text-sm text-slate-600">
          Ada versi baru? Klik <strong className="font-semibold">Perbarui</strong>, unggah arsip
          atau tarik dari Git, lalu tinjau. Data seperti .env dan folder storage tidak ditimpa.
        </p>
      </div>
      <ul className="divide-y divide-slate-100 border-t border-slate-100">
        {items.map((p) => {
          const Icon = p.family === 'node' ? Hexagon : p.family === 'python' ? FileCode2 : Globe;
          return (
            <li
              key={p.ref}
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
                  <span className="truncate font-semibold text-ink">{p.name}</span>
                  <Badge tone="neutral">{p.label}</Badge>
                  {p.phpVersion && <Badge tone="neutral">PHP {p.phpVersion}</Badge>}
                  {p.main && <Badge tone="info">Situs utama</Badge>}
                  {p.accessPort && <PortLink vmId={vmId} port={p.accessPort} />}
                  {p.domain && p.kind === 'app' && (
                    <a
                      href={`http://${p.domain}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-info-fg hover:underline"
                    >
                      {p.domain}
                      <ExternalLink aria-hidden="true" className="h-3 w-3" />
                    </a>
                  )}
                </div>
                <p className="mt-0.5 truncate text-xs text-slate-500">
                  {p.updatedAt
                    ? `Diperbarui ${formatTime(p.updatedAt)}`
                    : `Dibuat ${formatTime(p.createdAt)}`}
                  {p.git && (
                    <span title={`${p.git.url} (${p.git.branch})`}>
                      {' '}
                      · Git: {gitLabel(p.git.url)} ({p.git.branch})
                    </span>
                  )}
                  {p.keep.length > 0 && <span> · {p.keep.length} berkas dilindungi</span>}
                </p>
              </div>
              <RowActions
                label={p.name}
                primary={
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`Perbarui ${p.name}`}
                    onClick={() => onUpdate(p)}
                  >
                    Perbarui
                  </Button>
                }
                items={menuFor(p)}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
