import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, ExternalLink, Radio, Trash2, Unplug } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ButtonAnchor,
  ConfirmDialog,
  Modal,
  PageHeader,
  RowActions,
  Table,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { formatRemaining, formatTime } from '../../lib/format';
import type { AdminPreview } from '../../lib/types';

export function AdminPreviewsPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['admin-previews'],
    refetchInterval: 5_000,
    queryFn: () => api<{ enabled: boolean; items: AdminPreview[] }>('/api/admin/previews'),
  });
  const [target, setTarget] = useState<AdminPreview | null>(null);
  const [expiryTarget, setExpiryTarget] = useState<AdminPreview | null>(null);
  const [duration, setDuration] = useState<string>('30d');
  const onErr = (e: Error) => toast.show('error', e.message);

  const revoke = useMutation({
    mutationFn: (p: AdminPreview) => api(`/api/admin/previews/${p.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.show('success', 'Preview dicabut dan semua koneksinya diputus.');
      setTarget(null);
      await qc.invalidateQueries({ queryKey: ['admin-previews'] });
    },
    onError: onErr,
  });
  const setExpiry = useMutation({
    mutationFn: (p: AdminPreview) =>
      api(`/api/admin/previews/${p.id}/expiry`, { method: 'POST', body: { duration } }),
    onSuccess: async () => {
      toast.show('success', 'Masa berlaku preview diubah. Pemilik diberi tahu lewat notifikasi.');
      setExpiryTarget(null);
      await qc.invalidateQueries({ queryKey: ['admin-previews'] });
    },
    onError: onErr,
  });
  const check = useMutation({
    mutationFn: (p: AdminPreview) =>
      api<{ listening: boolean }>(`/api/vms/${p.vmId}/previews/${p.id}/check`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (r, p) =>
      toast.show(
        r.listening ? 'success' : 'warning',
        r.listening
          ? `Port ${p.port} di VM "${p.vmName}" sedang dipakai aplikasi.`
          : `Tidak ada aplikasi di port ${p.port} VM "${p.vmName}". Pemilik belum menjalankannya atau sudah berhenti.`,
      ),
    onError: onErr,
  });

  const items = list.data?.items ?? [];
  const liveCount = items.filter((p) => p.live).length;

  return (
    <div>
      <PageHeader
        icon={<Radio className="h-5 w-5" />}
        title="Preview Live"
        description="Semua preview web yang aktif di VM client. Daftar diperbarui otomatis tiap beberapa detik. Kamu bisa mengecek port dan mencabut preview mana pun."
      />
      {list.data && !list.data.enabled && (
        <p
          role="status"
          className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
        >
          Fitur preview belum aktif. Isi PREVIEW_BASE_DOMAIN di env server dan siapkan DNS wildcard
          (lihat docs/DEPLOY.md).
        </p>
      )}
      <p className="mt-4 text-sm text-slate-600">
        {items.length} preview aktif, {liveCount} sedang dipakai.
      </p>
      <div className="mt-3">
        <Table
          rows={list.data?.items}
          loading={list.isLoading}
          error={list.error?.message}
          rowKey={(p) => p.id}
          emptyMessage="Belum ada preview aktif. Preview muncul di sini saat client membuatnya dari menu Preview Web."
          columns={[
            {
              header: 'VM / Pemilik',
              render: (p) => (
                <div>
                  <p className="font-medium text-ink">{p.vmName}</p>
                  <p className="text-xs text-slate-500">{p.owner}</p>
                </div>
              ),
            },
            {
              header: 'Preview',
              render: (p) => (
                <div>
                  <p>{p.label || `Port ${p.port}`}</p>
                  <p className="text-xs text-slate-500">Port {p.port}</p>
                </div>
              ),
            },
            {
              header: 'Status',
              render: (p) =>
                p.live ? (
                  <Badge tone="success" dot>
                    Live{p.connections > 0 ? ` · ${p.connections} koneksi` : ''}
                  </Badge>
                ) : (
                  <Badge tone="neutral">Siaga</Badge>
                ),
            },
            {
              header: 'Akses',
              render: (p) =>
                p.access === 'password' ? (
                  <Badge tone="info">Kata sandi</Badge>
                ) : (
                  <Badge tone="warning">Publik</Badge>
                ),
            },
            {
              header: 'Akses terakhir',
              render: (p) => (p.lastAccessAt ? formatTime(p.lastAccessAt) : 'Belum ada'),
            },
            { header: 'Berakhir', render: (p) => formatRemaining(p.expiresAt) },
            {
              header: 'Aksi',
              align: 'right',
              shrink: true,
              render: (p) => (
                <RowActions
                  label={p.label || p.url}
                  primary={
                    <ButtonAnchor
                      size="sm"
                      icon={<ExternalLink />}
                      href={p.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Buka
                    </ButtonAnchor>
                  }
                  items={[
                    {
                      key: 'check',
                      label: 'Cek port',
                      icon: <Unplug />,
                      disabled: check.isPending && check.variables?.id === p.id,
                      onSelect: () => check.mutate(p),
                    },
                    {
                      key: 'expiry',
                      label: 'Masa berlaku',
                      icon: <CalendarClock />,
                      onSelect: () => {
                        setDuration(p.permanent ? 'permanent' : '30d');
                        setExpiryTarget(p);
                      },
                    },
                    {
                      key: 'revoke',
                      label: 'Cabut',
                      icon: <Trash2 />,
                      danger: true,
                      separator: true,
                      onSelect: () => setTarget(p),
                    },
                  ]}
                />
              ),
            },
          ]}
        />
      </div>

      <Modal
        open={!!expiryTarget}
        title="Atur masa berlaku preview"
        onClose={() => setExpiryTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setExpiryTarget(null)}>
              Batal
            </Button>
            <Button
              loading={setExpiry.isPending}
              onClick={() => expiryTarget && setExpiry.mutate(expiryTarget)}
            >
              Simpan
            </Button>
          </>
        }
      >
        {expiryTarget && (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-slate-600">
              Preview port {expiryTarget.port} milik {expiryTarget.owner} di VM "
              {expiryTarget.vmName}". Sekarang: {formatRemaining(expiryTarget.expiresAt)}.
            </p>
            <label className="text-sm font-medium text-slate-700" htmlFor="expiry">
              Berlaku selama (dihitung dari sekarang)
            </label>
            <select
              id="expiry"
              className="h-10 w-full px-3"
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
            >
              <option value="30d">1 bulan (30 hari)</option>
              <option value="90d">3 bulan</option>
              <option value="180d">6 bulan</option>
              <option value="365d">1 tahun</option>
              <option value="permanent">Permanen (sampai dicabut)</option>
            </select>
            <p className="text-xs text-slate-500">
              Preview permanen tidak bisa diubah oleh pemilik, hanya dicabut. Pemilik diberi tahu
              lewat notifikasi.
            </p>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!target}
        title="Cabut preview ini?"
        message={
          target
            ? `Preview port ${target.port} milik ${target.owner} di VM "${target.vmName}" akan dihapus dan semua koneksinya diputus. Pemilik bisa membuat yang baru.`
            : ''
        }
        confirmLabel="Cabut preview"
        loading={revoke.isPending}
        onConfirm={() => target && revoke.mutate(target)}
        onCancel={() => setTarget(null)}
      />
    </div>
  );
}
