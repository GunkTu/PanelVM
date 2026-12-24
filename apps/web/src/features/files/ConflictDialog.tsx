import { useState } from 'react';
import { Button, Modal } from '../../components';
import { formatBytes, formatTime } from '../../lib/format';
import type { Conflict, ConflictChoice } from './uploadUtils';

const OPTIONS: { value: ConflictChoice; label: string; hint: string }[] = [
  { value: 'both', label: 'Simpan keduanya', hint: 'Item baru diberi nama "(salinan)"' },
  { value: 'skip', label: 'Lewati', hint: 'Biarkan file yang lama' },
  { value: 'replace', label: 'Timpa', hint: 'File lama diganti' },
];

/**
 * Dialog bentrok nama: tiap nama yang sudah ada di folder tujuan boleh dilewati, ditimpa, atau disimpan
 * berdampingan. Tombol di atas menerapkan satu pilihan ke semua sekaligus.
 */
export function ConflictDialog({
  title,
  conflicts,
  onResolve,
  onCancel,
}: {
  title: string;
  conflicts: Conflict[];
  onResolve: (choices: Record<string, ConflictChoice>) => void;
  onCancel: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>(() =>
    Object.fromEntries(conflicts.map((c) => [c.name, 'both' as ConflictChoice])),
  );
  const applyAll = (v: ConflictChoice) =>
    setChoices(
      Object.fromEntries(
        conflicts.map((c) => [c.name, v === 'replace' && !c.canReplace ? 'skip' : v]),
      ),
    );
  const replacing = Object.entries(choices).filter(([, v]) => v === 'replace').length;

  return (
    <Modal
      open
      wide
      title={title}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Batal
          </Button>
          <Button onClick={() => onResolve(choices)}>Lanjutkan</Button>
        </>
      }
    >
      <p className="text-sm text-slate-600">
        {conflicts.length === 1
          ? 'Satu nama sudah ada di folder tujuan.'
          : `${conflicts.length} nama sudah ada di folder tujuan.`}{' '}
        Pilih apa yang dilakukan untuk masing-masing.
      </p>
      {conflicts.length > 1 && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-500">Terapkan ke semua:</span>
          {OPTIONS.map((o) => (
            <Button key={o.value} size="sm" variant="secondary" onClick={() => applyAll(o.value)}>
              {o.label}
            </Button>
          ))}
        </div>
      )}
      <ul className="mt-3 max-h-80 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200">
        {conflicts.map((c) => (
          <li key={c.name} className="p-3">
            <p className="truncate text-sm font-medium text-slate-900" title={c.name}>
              {c.name}
              {c.isDir && <span className="ml-2 text-xs text-slate-500">(folder)</span>}
            </p>
            <p className="mt-0.5 text-xs text-slate-500">
              Sudah ada: {c.isDir ? 'folder' : formatBytes(c.existingSize)} ·{' '}
              {formatTime(c.existingMtime)}
              {c.newSize !== undefined && (
                <>
                  {' '}
                  | Baru: {formatBytes(c.newSize)}
                  {c.newMtime ? ` · ${formatTime(c.newMtime)}` : ''}
                </>
              )}
            </p>
            <div
              role="radiogroup"
              aria-label={`Pilihan untuk ${c.name}`}
              className="mt-2 inline-flex overflow-hidden rounded-lg border border-slate-300 text-sm"
            >
              {OPTIONS.map((o) => {
                const disabled = o.value === 'replace' && !c.canReplace;
                const on = choices[c.name] === o.value;
                return (
                  <button
                    key={o.value}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={disabled}
                    title={disabled ? 'Folder tidak bisa ditimpa' : o.hint}
                    onClick={() => setChoices((s) => ({ ...s, [c.name]: o.value }))}
                    className={`px-3 py-1.5 transition-colors ${on ? (o.value === 'replace' ? 'bg-error text-white' : 'bg-navy text-white') : 'bg-surface text-slate-700 hover:bg-slate-50'} ${disabled ? 'cursor-not-allowed opacity-40' : ''} border-r border-slate-300 last:border-r-0`}
                  >
                    {o.label}
                  </button>
                );
              })}
            </div>
          </li>
        ))}
      </ul>
      {replacing > 0 && (
        <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-900">
          {replacing} file lama akan diganti dan tidak bisa dikembalikan.
        </p>
      )}
    </Modal>
  );
}
