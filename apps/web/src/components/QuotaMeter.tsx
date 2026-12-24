import { ProgressBar } from './ProgressBar';

/**
 * Penghitung kuota: "label  terpakai / batas" dengan bar di bawahnya. Angka selalu tampil (tidak bergantung warna);
 * bar berubah kuning/merah saat mendekati penuh. Batas 0 dianggap penuh.
 */
export function QuotaMeter({
  label,
  used,
  max,
  hint,
  className = '',
}: {
  label: string;
  used: number;
  max: number;
  /** Keterangan kecil di bawah bar, mis. cara menambah kuota. */
  hint?: string;
  className?: string;
}) {
  const full = used >= max;
  const percent = max > 0 ? (used / max) * 100 : 100;
  return (
    <div className={`card flex flex-col gap-1.5 px-4 py-3 ${className}`} data-testid="quota-meter">
      <div className="flex items-baseline justify-between gap-4 text-sm">
        <span className="text-slate-600">{label}</span>
        <span className={`font-semibold tabular-nums ${full ? 'text-error-fg' : 'text-ink'}`}>
          {used} / {max}
          {full && <span className="ml-1.5 text-xs font-medium">penuh</span>}
        </span>
      </div>
      <ProgressBar percent={percent} label={`${label}: ${used} dari ${max}`} />
      {hint && <p className="text-xs text-slate-500">{hint}</p>}
    </div>
  );
}
