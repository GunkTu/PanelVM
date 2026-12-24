import { CheckCircle2, ChevronDown, ChevronUp, CircleAlert, Loader2, X } from 'lucide-react';
import { useState } from 'react';
import { ProgressBar } from '../../components';
import { formatBytes } from '../../lib/format';
import { formatEta, formatSpeed, type UploadItem } from './uploadUtils';

/**
 * Panel unggahan melayang di pojok kanan bawah (seperti Google Drive): ringkasan total di kepala, rincian per file
 * di bawahnya dengan bar satu warna, kecepatan, sisa waktu, dan tombol batal.
 */
export function UploadTray({
  items,
  onCancel,
  onClear,
}: {
  items: UploadItem[];
  onCancel: (id: number) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(true);
  if (items.length === 0) return null;

  const active = items.filter((u) => u.status === 'uploading' || u.status === 'queued');
  const finished = items.length - active.length;
  const totalBytes = items.reduce((t, u) => t + u.file.size, 0);
  const loadedBytes = items.reduce(
    (t, u) => t + (u.status === 'done' ? u.file.size : Math.min(u.loaded, u.file.size)),
    0,
  );
  const percent = totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0;
  const current = items.find((u) => u.status === 'uploading');
  const failed = items.filter((u) => u.status === 'error').length;

  const title =
    active.length > 0
      ? `Mengunggah ${finished + 1} dari ${items.length} file`
      : failed > 0
        ? `${items.length - failed} berhasil, ${failed} gagal`
        : `${items.length} file selesai diunggah`;

  return (
    <section
      aria-label="Unggahan"
      className="fixed right-4 bottom-4 z-40 w-[calc(100vw-2rem)] max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-surface shadow-(--shadow-pop) animate-pop-in"
    >
      <header className="flex items-center gap-2 bg-navy px-4 py-3 text-white">
        {active.length > 0 ? (
          <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
        ) : failed > 0 ? (
          <CircleAlert aria-hidden="true" className="h-4 w-4 shrink-0 text-yellow" />
        ) : (
          <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-green-300" />
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{title}</p>
          {active.length > 0 && current && (
            <p className="truncate text-xs text-slate-300">
              {formatSpeed(current.speed)}
              {formatEta(totalBytes - loadedBytes, current.speed) &&
                ` · sisa ${formatEta(totalBytes - loadedBytes, current.speed)}`}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label={open ? 'Ciutkan' : 'Bentangkan'}
          className="rounded p-1 text-slate-200 hover:bg-white/10"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? (
            <ChevronDown aria-hidden="true" className="h-4 w-4" />
          ) : (
            <ChevronUp aria-hidden="true" className="h-4 w-4" />
          )}
        </button>
        {active.length === 0 && (
          <button
            type="button"
            aria-label="Tutup panel unggahan"
            className="rounded p-1 text-slate-200 hover:bg-white/10"
            onClick={onClear}
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </header>

      {active.length > 0 && (
        <div className="px-4 pt-3">
          <ProgressBar solid percent={percent} label="Total unggahan" />
          <p className="mt-1 text-xs text-slate-500">
            {formatBytes(loadedBytes)} dari {formatBytes(totalBytes)} · {percent}%
          </p>
        </div>
      )}

      {open && (
        <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto px-4 py-1">
          {items.map((u) => {
            const pct =
              u.status === 'done' ? 100 : Math.round((u.loaded / Math.max(1, u.file.size)) * 100);
            return (
              <li key={u.id} className="py-2.5 text-sm">
                <div className="flex items-center gap-2">
                  <span
                    className="min-w-0 flex-1 truncate font-medium text-slate-800"
                    title={u.name}
                  >
                    {u.name}
                  </span>
                  {(u.status === 'uploading' || u.status === 'queued') && (
                    <button
                      type="button"
                      aria-label={`Batalkan unggahan ${u.name}`}
                      title="Batalkan"
                      className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-error-fg"
                      onClick={() => onCancel(u.id)}
                    >
                      <X aria-hidden="true" className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {u.status === 'done' && (
                    <CheckCircle2
                      aria-label="Selesai"
                      className="h-4 w-4 shrink-0 text-success-fg"
                    />
                  )}
                  {u.status === 'error' && (
                    <CircleAlert aria-label="Gagal" className="h-4 w-4 shrink-0 text-error-fg" />
                  )}
                </div>
                {u.status === 'uploading' && (
                  <>
                    <ProgressBar
                      solid
                      percent={pct}
                      label={`Unggah ${u.name}`}
                      className="mt-1.5"
                    />
                    <p className="mt-1 text-xs text-slate-500">
                      {formatBytes(u.loaded)} / {formatBytes(u.file.size)} · {pct}% ·{' '}
                      {formatSpeed(u.speed)}
                      {formatEta(u.file.size - u.loaded, u.speed) &&
                        ` · sisa ${formatEta(u.file.size - u.loaded, u.speed)}`}
                    </p>
                  </>
                )}
                {u.status === 'queued' && (
                  <p className="mt-0.5 text-xs text-slate-500">
                    Menunggu giliran · {formatBytes(u.file.size)}
                  </p>
                )}
                {u.status === 'done' && (
                  <p className="mt-0.5 text-xs text-slate-500">
                    Selesai · {formatBytes(u.file.size)}
                    {u.overwrite && ' · menimpa file lama'}
                  </p>
                )}
                {u.status === 'cancelled' && (
                  <p className="mt-0.5 text-xs text-slate-500">Dibatalkan</p>
                )}
                {u.status === 'error' && <p className="mt-0.5 text-xs text-error-fg">{u.error}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
