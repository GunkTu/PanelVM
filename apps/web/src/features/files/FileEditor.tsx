import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { Button, ButtonAnchor, Modal, Skeleton, useToast } from '../../components';
import { api } from '../../lib/api';
import { formatBytes } from '../../lib/format';

/**
 * Editor teks yang terbuka langsung saat file diklik. Ctrl+S menyimpan tanpa menutup; menutup dengan perubahan
 * yang belum disimpan meminta konfirmasi. Untuk file biner atau terlalu besar, pesan dari server ditampilkan
 * beserta tombol Unduh.
 */
export function FileEditor({
  vmId,
  path,
  onClose,
}: {
  vmId: string;
  path: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [wrap, setWrap] = useState(false);
  const [askDiscard, setAskDiscard] = useState(false);

  const file = useQuery({
    queryKey: ['file-content', vmId, path],
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const r = await api<{ content: string; mode: string; size: number }>(
        `/api/vms/${vmId}/files/content?path=${encodeURIComponent(path)}`,
      );
      setText(r.content);
      setSaved(r.content);
      return r;
    },
  });
  const dirty = text !== null && text !== saved;

  const save = useMutation({
    mutationFn: (content: string) =>
      api(`/api/vms/${vmId}/files/content`, { method: 'PUT', body: { path, content } }),
    onSuccess: async (_r, content) => {
      setSaved(content);
      toast.show('success', `${path.split('/').pop()} disimpan.`);
      await qc.invalidateQueries({ queryKey: ['files', vmId] });
      await qc.invalidateQueries({ queryKey: ['file-log', vmId] });
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const requestClose = useCallback(() => {
    if (dirty) setAskDiscard(true);
    else onClose();
  }, [dirty, onClose]);

  // Ctrl+S / Cmd+S menyimpan; peringatan bila tab ditutup dengan perubahan belum disimpan.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (text !== null && dirty && !save.isPending) save.mutate(text);
      }
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [text, dirty, save]);

  const name = path.split('/').pop() ?? path;
  const lines = text === null ? 0 : text.split('\n').length;

  return (
    <Modal
      open
      xl
      title={`${dirty ? '● ' : ''}${name}`}
      onClose={requestClose}
      footer={
        askDiscard ? (
          <>
            <span className="mr-auto self-center text-sm text-amber-800">
              Perubahan belum disimpan.
            </span>
            <Button variant="ghost" onClick={() => setAskDiscard(false)}>
              Lanjut mengedit
            </Button>
            <Button variant="ghost" className="!text-error-fg" onClick={onClose}>
              Buang perubahan
            </Button>
            <Button
              loading={save.isPending}
              onClick={() => text !== null && save.mutate(text, { onSuccess: () => onClose() })}
            >
              Simpan dan tutup
            </Button>
          </>
        ) : (
          <>
            <span className="mr-auto hidden self-center text-xs text-slate-500 sm:inline">
              Ctrl+S untuk menyimpan
            </span>
            <label className="flex items-center gap-1.5 self-center text-xs text-slate-600">
              <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} />
              Bungkus baris
            </label>
            <Button variant="ghost" onClick={requestClose}>
              Tutup
            </Button>
            <Button
              loading={save.isPending}
              disabled={text === null || !dirty}
              onClick={() => text !== null && save.mutate(text)}
            >
              Simpan
            </Button>
          </>
        )
      }
    >
      <p className="mb-2 truncate font-mono text-xs text-slate-500" title={path}>
        {path}
        {file.data && ` · ${formatBytes(file.data.size)} · izin ${file.data.mode}`}
        {text !== null && ` · ${lines} baris`}
      </p>
      {file.isLoading && <Skeleton className="h-64" />}
      {file.error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
          <p>{file.error.message}</p>
          <div className="mt-3">
            <ButtonAnchor
              size="sm"
              href={`/api/vms/${vmId}/files/download?path=${encodeURIComponent(path)}`}
            >
              Unduh file ini
            </ButtonAnchor>
          </div>
        </div>
      )}
      {text !== null && (
        <textarea
          aria-label="Isi file"
          spellCheck={false}
          autoFocus
          wrap={wrap ? 'soft' : 'off'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="h-[60vh] w-full rounded-md border border-slate-300 p-3 font-mono text-xs leading-5"
        />
      )}
    </Modal>
  );
}
