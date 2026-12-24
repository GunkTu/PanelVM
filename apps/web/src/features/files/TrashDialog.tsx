import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { File as FileIcon, Folder, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  Button,
  ConfirmDialog,
  Modal,
  RowActions,
  Table,
  useToast,
  type Column,
} from '../../components';
import { api, ApiError } from '../../lib/api';
import { formatBytes, formatRemaining, formatTime, parentPath } from '../../lib/format';
import type { TrashItem } from '../../lib/types';

interface TrashList {
  items: TrashItem[];
  retentionDays: number;
}

type Confirm = { kind: 'purge'; item: TrashItem } | { kind: 'empty' } | null;

function Body({
  vmId,
  onClose,
  onChanged,
}: {
  vmId: string;
  onClose: () => void;
  /** Dipanggil setelah ada item yang dipulihkan, supaya daftar file di belakang dialog ikut diperbarui. */
  onChanged: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const base = `/api/vms/${vmId}/files/trash`;
  const key = ['files-trash', vmId];
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [conflict, setConflict] = useState<TrashItem | null>(null);

  const list = useQuery({ queryKey: key, queryFn: () => api<TrashList>(base) });
  const reload = () => qc.invalidateQueries({ queryKey: key });

  const restore = useMutation({
    mutationFn: ({ item, rename }: { item: TrashItem; rename: boolean }) =>
      api<{ path: string }>(`${base}/restore`, {
        method: 'POST',
        body: { id: item.id, onConflict: rename ? 'rename' : 'fail' },
      }),
    onSuccess: async (r, { item }) => {
      setConflict(null);
      toast.show('success', `"${item.name}" dipulihkan ke ${r.path}.`);
      onChanged();
      await reload();
    },
    onError: (e: Error, { item }) => {
      if (e instanceof ApiError && e.code === 'exists') setConflict(item);
      else toast.show('error', e.message);
    },
  });

  const purge = useMutation({
    mutationFn: (item: TrashItem) =>
      api(`${base}/purge`, { method: 'POST', body: { id: item.id } }),
    onSuccess: async (_r, item) => {
      setConfirm(null);
      toast.show('success', `"${item.name}" dihapus selamanya dari Tempat Sampah.`);
      await reload();
    },
    onError: async (e: Error) => {
      setConfirm(null);
      toast.show('error', e.message);
      await reload();
    },
  });

  const empty = useMutation({
    mutationFn: () => api<{ count: number }>(`${base}/empty`, { method: 'POST', body: {} }),
    onSuccess: async (r) => {
      setConfirm(null);
      toast.show('success', `Tempat Sampah dikosongkan (${r.count} item dihapus selamanya).`);
      await reload();
    },
    onError: async (e: Error) => {
      setConfirm(null);
      toast.show('error', e.message);
      await reload();
    },
  });

  const items = list.data?.items;
  const retention = list.data?.retentionDays;

  const columns: Column<TrashItem>[] = [
    {
      header: 'Nama',
      render: (i) => (
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden="true" className="shrink-0 text-slate-500">
            {i.kind === 'dir' ? <Folder className="h-4 w-4" /> : <FileIcon className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <div className="max-w-64 truncate font-medium text-ink" title={i.name}>
              {i.name}
            </div>
            <div className="max-w-64 truncate text-xs text-slate-500" title={i.originalPath}>
              dari {parentPath(i.originalPath)}
            </div>
          </div>
        </div>
      ),
    },
    {
      header: 'Ukuran',
      align: 'right',
      shrink: true,
      render: (i) => (i.size === null ? '—' : formatBytes(i.size)),
    },
    {
      header: 'Dihapus',
      shrink: true,
      render: (i) => (
        <div>
          <div>{formatTime(i.deletedAt)}</div>
          <div className="text-xs text-slate-500">
            oleh {i.by === 'admin' ? 'Admin' : 'Pemilik VM'}
          </div>
        </div>
      ),
    },
    {
      header: 'Dihapus otomatis',
      shrink: true,
      render: (i) => <span title={formatTime(i.expiresAt)}>{formatRemaining(i.expiresAt)}</span>,
    },
    {
      header: 'Aksi',
      align: 'right',
      shrink: true,
      render: (i) => (
        <RowActions
          label={i.name}
          primary={
            <Button
              size="xs"
              variant="secondary"
              icon={<RotateCcw className="h-3.5 w-3.5" />}
              loading={restore.isPending && restore.variables?.item.id === i.id}
              onClick={() => restore.mutate({ item: i, rename: false })}
            >
              Pulihkan
            </Button>
          }
          items={[
            {
              key: 'purge',
              label: 'Hapus selamanya',
              danger: true,
              icon: <Trash2 className="h-4 w-4" />,
              onSelect: () => setConfirm({ kind: 'purge', item: i }),
            },
          ]}
        />
      ),
    },
  ];

  return (
    <>
      <Modal
        open
        xl
        title="Tempat Sampah"
        onClose={onClose}
        footer={
          <>
            <Button
              variant="danger-ghost"
              icon={<Trash2 className="h-4 w-4" />}
              disabled={!items?.length}
              onClick={() => setConfirm({ kind: 'empty' })}
            >
              Kosongkan sampah
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Tutup
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-slate-600">
          Item yang dihapus dari File Manager disimpan di VM ini
          {retention ? ` selama ${retention} hari` : ''}, lalu dihapus otomatis. Ruang disk baru
          lega setelah item dihapus selamanya.
        </p>
        <Table
          columns={columns}
          rows={items}
          rowKey={(i) => i.id}
          loading={list.isLoading}
          error={list.error?.message}
          emptyMessage="Tempat Sampah kosong. File atau folder yang Anda hapus lewat File Manager akan muncul di sini dan bisa dipulihkan."
        />
      </Modal>

      <ConfirmDialog
        open={confirm?.kind === 'purge'}
        title="Hapus selamanya"
        message={
          confirm?.kind === 'purge'
            ? `"${confirm.item.name}" akan dihapus selamanya dari VM dan tidak bisa dipulihkan lagi.`
            : ''
        }
        confirmLabel="Hapus selamanya"
        loading={purge.isPending}
        onConfirm={() => confirm?.kind === 'purge' && purge.mutate(confirm.item)}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm?.kind === 'empty'}
        title="Kosongkan Tempat Sampah"
        message={`Semua item di Tempat Sampah VM ini (${items?.length ?? 0}) akan dihapus selamanya dan tidak bisa dipulihkan lagi.`}
        requireText="kosongkan"
        confirmLabel="Kosongkan"
        loading={empty.isPending}
        onConfirm={() => empty.mutate()}
        onCancel={() => setConfirm(null)}
      />

      <Modal
        open={!!conflict}
        title="Nama sudah dipakai"
        onClose={() => setConflict(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConflict(null)}>
              Batal
            </Button>
            <Button
              variant="primary"
              loading={restore.isPending}
              onClick={() => conflict && restore.mutate({ item: conflict, rename: true })}
            >
              Pulihkan dengan nama baru
            </Button>
          </>
        }
      >
        <p>
          Di <code>{conflict ? parentPath(conflict.originalPath) : ''}</code> sudah ada item bernama{' '}
          <b>{conflict?.name}</b>. Item yang sudah ada tidak akan ditimpa. Pulihkan dengan nama baru
          (mis. <i>nama (dipulihkan)</i>), atau batalkan lalu ubah nama yang lama dulu.
        </p>
      </Modal>
    </>
  );
}

/** Daftar isi Tempat Sampah VM: pulihkan, hapus selamanya, kosongkan. Dipasang hanya saat terbuka. */
export function TrashDialog({
  vmId,
  open,
  onClose,
  onChanged,
}: {
  vmId: string;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  return open ? <Body vmId={vmId} onClose={onClose} onChanged={onChanged} /> : null;
}
