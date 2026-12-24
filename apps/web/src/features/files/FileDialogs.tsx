import { useMutation, useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, ButtonAnchor, Input, JobLog, Modal, useToast } from '../../components';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import type { Job } from '../../lib/types';
import { ACTION_LABEL, filenameFromUrl } from './fileTypes';

/** Unduh file dari URL (Google Drive, Dropbox, atau link https langsung) langsung ke VM, tanpa lewat browser. */
export function UploadUrlDialog({
  vmId,
  dir,
  open,
  onClose,
  onDone,
}: {
  vmId: string;
  dir: string;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [touchedName, setTouchedName] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  const reset = () => {
    setUrl('');
    setFilename('');
    setTouchedName(false);
    setOverwrite(false);
    setJobId(null);
  };
  const close = () => {
    reset();
    onClose();
  };

  const start = useMutation({
    mutationFn: () =>
      api<Job>(`/api/vms/${vmId}/files/upload-url`, {
        method: 'POST',
        body: { url, dir, filename, overwrite },
      }),
    onSuccess: (j) => setJobId(j.id),
    onError: (e: Error) => toast.show('error', e.message),
  });

  const isDrive = /drive\.google\.com/.test(url);
  return (
    <Modal
      open={open}
      wide
      title="Unggah dari URL atau Google Drive"
      onClose={close}
      footer={
        jobId ? (
          <Button onClick={close}>Tutup</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Batal
            </Button>
            <Button
              loading={start.isPending}
              disabled={!url || !filename}
              onClick={() => start.mutate()}
            >
              Unduh ke VM
            </Button>
          </>
        )
      }
    >
      {jobId ? (
        <JobLog vmId={vmId} jobId={jobId} onDone={onDone} />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-slate-600">
            VM mengunduh file langsung dari sumbernya (tidak lewat browser dan panel), jadi cepat
            untuk file besar. Tujuan: <code>{dir}</code>
          </p>
          <Input
            label="URL file"
            hint="https://... (Google Drive: bagikan sebagai 'Siapa saja yang memiliki link', lalu salin link file-nya; Dropbox dan link langsung juga bisa)."
            value={url}
            onChange={(e) => {
              const v = e.target.value;
              setUrl(v);
              if (!touchedName) setFilename(filenameFromUrl(v));
            }}
            autoFocus
          />
          <Input
            label="Simpan sebagai (nama file)"
            hint={
              isDrive
                ? 'Google Drive tidak menyertakan nama di link; isi nama file beserta ekstensinya, mis. proyek.zip.'
                : 'Nama file di VM, beserta ekstensinya.'
            }
            value={filename}
            onChange={(e) => {
              setTouchedName(true);
              setFilename(e.target.value);
            }}
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
            />
            Timpa bila nama file sudah ada
          </label>
        </div>
      )}
    </Modal>
  );
}

export type ExtractTarget = 'folder' | 'here' | 'custom';

/** Pilihan tujuan dan perilaku saat mengekstrak arsip. */
export function ExtractDialog({
  archive,
  dir,
  loading,
  onClose,
  onExtract,
}: {
  archive: string | null;
  dir: string;
  loading: boolean;
  onClose: () => void;
  onExtract: (o: { destDir: string; intoFolder: boolean; overwrite: boolean }) => void;
}) {
  const [target, setTarget] = useState<ExtractTarget>('folder');
  const [custom, setCustom] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const stem = (archive ?? '').replace(/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|zip)$/i, '');
  const customOk = custom.startsWith('/') && !custom.includes('\0');

  return (
    <Modal
      open={!!archive}
      title={`Ekstrak ${archive ?? ''}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button
            loading={loading}
            disabled={target === 'custom' && !customOk}
            onClick={() =>
              onExtract({
                destDir: target === 'custom' ? custom : dir,
                intoFolder: target === 'folder',
                overwrite,
              })
            }
          >
            Ekstrak
          </Button>
        </>
      }
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 font-medium text-slate-800">Ekstrak ke</legend>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="extract-target"
            checked={target === 'folder'}
            onChange={() => setTarget('folder')}
          />
          <span>
            Folder baru <code>{stem}/</code> (disarankan, isi tidak berserakan)
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="extract-target"
            checked={target === 'here'}
            onChange={() => setTarget('here')}
          />
          <span>
            Folder ini (<code>{dir}</code>)
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="extract-target"
            checked={target === 'custom'}
            onChange={() => setTarget('custom')}
          />
          <span>Folder lain</span>
        </label>
        {target === 'custom' && (
          <Input
            label="Path folder tujuan"
            hint="Path absolut, mis. /var/www/situs. Folder dibuat bila belum ada."
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
          />
        )}
      </fieldset>
      <label className="mt-4 flex items-start gap-2">
        <input
          type="checkbox"
          checked={overwrite}
          onChange={(e) => setOverwrite(e.target.checked)}
        />
        <span>
          Timpa file yang sudah ada
          <span className="block text-xs text-slate-500">
            Bila tidak dicentang, file yang sudah ada dilewati dan tidak diubah.
          </span>
        </span>
      </label>
    </Modal>
  );
}

interface LogItem {
  id: number;
  ts: number;
  user: string;
  action: string;
  target: string | null;
  result: string;
  meta: { destDir?: string; count?: number; bytes?: number; names?: string[] } | null;
}

/** Log operasi file di VM ini (siapa, kapan, apa). Diambil dari audit log; isi file tidak pernah dicatat. */
export function OperationLog({ vmId }: { vmId: string }) {
  const log = useQuery({
    queryKey: ['file-log', vmId],
    refetchInterval: 20_000,
    queryFn: () => api<{ items: LogItem[] }>(`/api/vms/${vmId}/files/log?limit=50`),
  });
  return (
    <div className="card mt-4 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">Log aktivitas file</h2>
        <Button
          variant="ghost"
          size="sm"
          icon={<RefreshCw className="h-4 w-4" />}
          loading={log.isFetching}
          onClick={() => void log.refetch()}
        >
          Muat ulang
        </Button>
      </div>
      {log.error && (
        <p role="alert" className="mt-2 text-sm text-error-fg">
          {log.error.message}
        </p>
      )}
      {log.data && log.data.items.length === 0 && (
        <p className="mt-3 text-sm text-slate-500">
          Belum ada aktivitas. Unggah, edit, salin, atau hapus file, dan jejaknya muncul di sini.
        </p>
      )}
      {log.data && log.data.items.length > 0 && (
        <ul className="mt-3 max-h-72 divide-y divide-slate-100 overflow-y-auto text-sm">
          {log.data.items.map((i) => (
            <li key={i.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5">
              <span className="w-36 shrink-0 text-xs text-slate-500">{formatTime(i.ts)}</span>
              <Badge tone={i.result === 'ok' ? 'info' : 'error'}>
                {ACTION_LABEL[i.action] ?? i.action}
              </Badge>
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={i.target ?? ''}>
                {i.target}
                {i.meta?.destDir && i.action === 'extract' ? ` → ${i.meta.destDir}` : ''}
                {typeof i.meta?.count === 'number' ? ` (${i.meta.count} item)` : ''}
              </span>
              <span className="text-xs text-slate-500">{i.user}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Pratinjau gambar langsung dari VM (hanya jenis gambar aman; SVG tidak ditampilkan). */
export function ImagePreview({
  vmId,
  path,
  onClose,
}: {
  vmId: string;
  path: string | null;
  onClose: () => void;
}) {
  const url = path ? `/api/vms/${vmId}/files/download?path=${encodeURIComponent(path)}` : '';
  return (
    <Modal
      open={!!path}
      xl
      title={path?.split('/').pop() ?? ''}
      onClose={onClose}
      footer={
        <>
          <ButtonAnchor size="sm" href={url}>
            Unduh
          </ButtonAnchor>
          <Button variant="ghost" onClick={onClose}>
            Tutup
          </Button>
        </>
      }
    >
      {path && (
        <img
          src={`${url}&inline=1`}
          alt={path.split('/').pop() ?? 'Pratinjau'}
          className="mx-auto max-h-[65vh] max-w-full rounded-md object-contain"
        />
      )}
    </Modal>
  );
}
