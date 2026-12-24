import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Megaphone, Pencil, Plus, Power, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  Modal,
  PageHeader,
  RowActions,
  Table,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { RichText } from '../announcements/richText';

interface Announcement {
  id: string;
  title: string;
  body: string;
  maxViews: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
  seenBy: number;
  dismissedBy: number;
}

interface Form {
  title: string;
  body: string;
  maxViews: string;
  active: boolean;
  resetViews: boolean;
}
const EMPTY: Form = { title: '', body: '', maxViews: '3', active: true, resetViews: false };
const HELP = `## Fitur baru
- **File Manager** baru: klik file langsung edit
- Menu **Statistik Web** untuk melihat kunjungan situs

Tulis paragraf biasa dengan baris kosong sebagai pemisah.`;

/** Admin menulis pengumuman pembaruan yang muncul sebagai jendela saat pengguna login. */
export function AdminAnnouncementsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({
    queryKey: ['admin-announcements'],
    queryFn: () => api<{ items: Announcement[] }>('/api/admin/announcements'),
  });
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [del, setDel] = useState<Announcement | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-announcements'] });

  const open = (a?: Announcement) => {
    setForm(
      a
        ? {
            title: a.title,
            body: a.body,
            maxViews: String(a.maxViews),
            active: a.active,
            resetViews: false,
          }
        : EMPTY,
    );
    setEditing(a ? a.id : 'new');
  };
  const viewsOk =
    /^\d{1,2}$/.test(form.maxViews) && Number(form.maxViews) >= 1 && Number(form.maxViews) <= 20;
  const valid = form.title.trim().length >= 3 && form.body.trim().length >= 3 && viewsOk;

  const save = useMutation({
    mutationFn: () =>
      editing === 'new'
        ? api('/api/admin/announcements', {
            method: 'POST',
            body: {
              title: form.title,
              body: form.body,
              maxViews: Number(form.maxViews),
              active: form.active,
            },
          })
        : api(`/api/admin/announcements/${editing}`, {
            method: 'PATCH',
            body: {
              title: form.title,
              body: form.body,
              maxViews: Number(form.maxViews),
              active: form.active,
              resetViews: form.resetViews,
            },
          }),
    onSuccess: async () => {
      toast.show(
        'success',
        editing === 'new'
          ? 'Pengumuman dibuat dan langsung tampil ke pengguna saat login.'
          : 'Pengumuman diperbarui.',
      );
      setEditing(null);
      await refresh();
    },
    onError: (e: Error) => toast.show('error', e.message),
  });
  const toggle = useMutation({
    mutationFn: (a: Announcement) =>
      api(`/api/admin/announcements/${a.id}`, { method: 'PATCH', body: { active: !a.active } }),
    onSuccess: refresh,
    onError: (e: Error) => toast.show('error', e.message),
  });
  const remove = useMutation({
    mutationFn: (a: Announcement) => api(`/api/admin/announcements/${a.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setDel(null);
      toast.show('success', 'Pengumuman dihapus.');
      await refresh();
    },
    onError: (e: Error) => {
      setDel(null);
      toast.show('error', e.message);
    },
  });

  return (
    <div>
      <PageHeader
        icon={<Megaphone className="h-5 w-5" />}
        title="Pengumuman"
        description="Tulis info pembaruan atau pemberitahuan. Pengumuman aktif muncul sebagai jendela saat pengguna login, dibatasi beberapa kali per orang."
        actions={
          <Button icon={<Plus className="h-4 w-4" />} onClick={() => open()}>
            Buat pengumuman
          </Button>
        }
      />
      <Table
        rows={list.data?.items}
        loading={list.isLoading}
        error={list.error?.message}
        rowKey={(a) => a.id}
        emptyMessage='Belum ada pengumuman. Klik "Buat pengumuman" untuk menulis info pembaruan pertama.'
        columns={[
          {
            header: 'Judul',
            render: (a) => (
              <div>
                <span className="font-medium">{a.title}</span>
                <p className="text-xs text-slate-500">Dibuat {formatTime(a.createdAt)}</p>
              </div>
            ),
          },
          {
            header: 'Status',
            render: (a) => (
              <Badge tone={a.active ? 'success' : 'neutral'}>
                {a.active ? 'Aktif' : 'Nonaktif'}
              </Badge>
            ),
          },
          { header: 'Maks. tampil', render: (a) => `${a.maxViews}x per pengguna` },
          {
            header: 'Sudah dilihat',
            render: (a) =>
              `${a.seenBy} pengguna${a.dismissedBy ? ` (${a.dismissedBy} menutup permanen)` : ''}`,
          },
          {
            header: 'Aksi',
            align: 'right',
            shrink: true,
            render: (a) => (
              <RowActions
                label={a.title}
                primary={
                  <Button variant="ghost" size="sm" icon={<Pencil />} onClick={() => open(a)}>
                    Ubah
                  </Button>
                }
                items={[
                  {
                    key: 'toggle',
                    label: a.active ? 'Nonaktifkan' : 'Aktifkan',
                    icon: <Power />,
                    disabled: toggle.isPending,
                    onSelect: () => toggle.mutate(a),
                  },
                  {
                    key: 'delete',
                    label: 'Hapus',
                    icon: <Trash2 />,
                    danger: true,
                    separator: true,
                    onSelect: () => setDel(a),
                  },
                ]}
              />
            ),
          },
        ]}
      />

      <Modal
        open={editing !== null}
        xl
        title={editing === 'new' ? 'Pengumuman baru' : 'Ubah pengumuman'}
        onClose={() => setEditing(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              Batal
            </Button>
            <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
              Simpan
            </Button>
          </>
        }
      >
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="flex flex-col gap-3">
            <Input
              label="Judul"
              maxLength={120}
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              autoFocus
            />
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ann-body" className="text-sm font-medium text-slate-700">
                Isi
              </label>
              <textarea
                id="ann-body"
                rows={11}
                maxLength={4000}
                value={form.body}
                placeholder={HELP}
                onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
                className="w-full p-3 font-mono text-xs leading-5"
              />
              <p className="text-xs text-slate-500">
                Format: <code>## judul bagian</code>, daftar dengan <code>- </code>,{' '}
                <code>**tebal**</code>. HTML tidak diproses.
              </p>
            </div>
            <Input
              label="Tampil maksimal (kali per pengguna)"
              type="number"
              min={1}
              max={20}
              hint="Dihitung sekali per login. Pengguna juga bisa menutupnya permanen."
              value={form.maxViews}
              onChange={(e) => setForm((f) => ({ ...f, maxViews: e.target.value }))}
            />
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
              />
              Aktif (ditampilkan ke pengguna)
            </label>
            {editing !== 'new' && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.resetViews}
                  onChange={(e) => setForm((f) => ({ ...f, resetViews: e.target.checked }))}
                />
                <span>
                  Tampilkan ulang ke semua pengguna
                  <span className="block text-xs text-slate-500">
                    Menghapus hitungan dilihat dan pilihan "jangan tampilkan lagi".
                  </span>
                </span>
              </label>
            )}
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium text-slate-700">Pratinjau</p>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <h2 className="mb-1 text-base font-semibold text-ink">
                {form.title || 'Judul pengumuman'}
              </h2>
              <RichText text={form.body || 'Isi pengumuman tampil di sini.'} />
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!del}
        title="Hapus pengumuman?"
        message={`"${del?.title ?? ''}" dihapus permanen beserta catatan siapa yang sudah melihatnya. Untuk sekadar menyembunyikan, gunakan Nonaktifkan.`}
        confirmLabel="Hapus"
        loading={remove.isPending}
        onConfirm={() => del && remove.mutate(del)}
        onCancel={() => setDel(null)}
      />
    </div>
  );
}
