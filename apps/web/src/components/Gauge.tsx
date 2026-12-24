/** Gauge melingkar: warna mengikuti beban (hijau, kuning >= 75%, merah >= 90%); angka selalu tertulis di tengah. */
export function Gauge({
  percent,
  label,
  size = 96,
}: {
  percent: number;
  label: string;
  size?: number;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const r = 34;
  const c = 2 * Math.PI * r;
  const color = p >= 90 ? '#dc2626' : p >= 75 ? '#f4bd20' : '#16a34a';
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(p)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="relative shrink-0"
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 80 80" className="h-full w-full -rotate-90" aria-hidden="true">
        <circle cx="40" cy="40" r={r} fill="none" stroke="var(--chart-grid)" strokeWidth="8" />
        <circle
          cx="40"
          cy="40"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c - (p / 100) * c}
          className="transition-all duration-700"
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-lg font-semibold text-ink">
        {Math.round(p)}%
      </span>
    </div>
  );
}
