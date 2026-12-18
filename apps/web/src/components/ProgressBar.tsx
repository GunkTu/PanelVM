/**
 * Bar progres. Bawaan: bar penggunaan yang berubah warna (hijau, kuning mulai 75%, merah mulai 90%). Dengan `solid`
 * warnanya satu saja (untuk kemajuan seperti unggahan, di mana persen tinggi bukan tanda bahaya). Angka selalu
 * ditampilkan di dekatnya (tidak bergantung warna).
 */
export function ProgressBar({
  percent,
  label,
  className = '',
  solid = false,
}: {
  percent: number;
  label: string;
  className?: string;
  solid?: boolean;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const tone = solid ? 'bg-info' : p >= 90 ? 'bg-error' : p >= 75 ? 'bg-yellow' : 'bg-success';
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(p)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={className}
    >
      <div className="h-2 overflow-hidden rounded-full bg-slate-200">
        <div
          className={`h-2 rounded-full ${tone} transition-[width] duration-300 ease-out`}
          style={{ width: `${p}%` }}
        />
      </div>
    </div>
  );
}
