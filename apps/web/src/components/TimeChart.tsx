import { useId, useMemo, useState } from 'react';

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  /** Isi area di bawah garis. */
  area?: boolean;
}

export interface ChartPoint {
  ts: number;
  [key: string]: number | null;
}

const W = 720;
const H = 210;
const PAD = { l: 46, r: 12, t: 10, b: 26 };

/** Batas atas sumbu Y yang "bulat" (1, 2, 5 x 10^n) dengan sedikit ruang di atas data. */
export function niceMax(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * exp;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
function timeLabel(ts: number, spanMs: number): string {
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return spanMs > 36 * 3_600_000 ? `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${hm}` : hm;
}

/**
 * Grafik garis/area ringan berbasis SVG (tanpa pustaka). Nilai null memutus garis (data tidak ada), sumbu Y
 * otomatis atau tetap (`yMax`, mis. 100 untuk persen), dan menyorot titik terdekat dengan tooltip saat disentuh.
 */
export function TimeChart({
  points,
  series,
  format,
  yMax,
  label,
  emptyText = 'Belum ada data untuk rentang ini.',
}: {
  points: ChartPoint[];
  series: ChartSeries[];
  format: (v: number) => string;
  yMax?: number;
  label: string;
  emptyText?: string;
}) {
  const uid = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);

  const model = useMemo(() => {
    if (points.length === 0) return null;
    const t0 = points[0]!.ts;
    const t1 = points[points.length - 1]!.ts;
    const span = Math.max(1, t1 - t0);
    let max = 0;
    for (const p of points) for (const s of series) max = Math.max(max, p[s.key] ?? 0);
    const top = yMax ?? niceMax(max * 1.1);
    const x = (ts: number) =>
      points.length === 1
        ? (PAD.l + W - PAD.r) / 2
        : PAD.l + ((ts - t0) / span) * (W - PAD.l - PAD.r);
    const y = (v: number) => PAD.t + (1 - Math.min(v, top) / top) * (H - PAD.t - PAD.b);
    const paths = series.map((s) => {
      const segs: string[][] = [];
      let cur: string[] = [];
      for (const p of points) {
        const v = p[s.key];
        if (v == null) {
          if (cur.length) segs.push(cur);
          cur = [];
        } else cur.push(`${x(p.ts).toFixed(1)},${y(v).toFixed(1)}`);
      }
      if (cur.length) segs.push(cur);
      return { s, segs };
    });
    const ticks = Array.from({ length: 5 }, (_, i) => t0 + (span * i) / 4);
    return { t0, t1, span, top, x, y, paths, ticks };
  }, [points, series, yMax]);

  if (!model)
    return (
      <p className="flex h-40 items-center justify-center rounded-lg bg-slate-50 text-sm text-slate-500">
        {emptyText}
      </p>
    );

  const hp = hover !== null ? points[hover] : null;
  const baseY = H - PAD.b;
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    let bd = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(model.x(p.ts) - px);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    setHover(best);
  };

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full touch-pan-y select-none"
        role="img"
        aria-label={label}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          {series.map((s) => (
            <linearGradient key={s.key} id={`${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        {[0, 1, 2, 3, 4].map((i) => {
          const v = (model.top * i) / 4;
          return (
            <g key={i}>
              <line
                x1={PAD.l}
                x2={W - PAD.r}
                y1={model.y(v)}
                y2={model.y(v)}
                stroke="var(--chart-grid)"
                strokeWidth="1"
              />
              <text
                x={PAD.l - 6}
                y={model.y(v) + 3}
                textAnchor="end"
                fontSize="10"
                fill="var(--chart-text)"
              >
                {format(v)}
              </text>
            </g>
          );
        })}
        {model.ticks.map((t, i) => (
          <text
            key={i}
            x={model.x(t)}
            y={H - 8}
            textAnchor={i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}
            fontSize="10"
            fill="var(--chart-text)"
          >
            {timeLabel(t, model.span)}
          </text>
        ))}
        {model.paths.map(({ s, segs }) =>
          segs.map((seg, i) => (
            <g key={`${s.key}-${i}`}>
              {s.area && seg.length > 1 && (
                <polygon
                  points={`${seg[0]!.split(',')[0]},${baseY} ${seg.join(' ')} ${seg[seg.length - 1]!.split(',')[0]},${baseY}`}
                  fill={`url(#${uid}-${s.key})`}
                />
              )}
              <polyline
                points={seg.length === 1 ? `${seg[0]} ${seg[0]}` : seg.join(' ')}
                fill="none"
                stroke={s.color}
                strokeWidth="1.8"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </g>
          )),
        )}
        {hp && (
          <g>
            <line
              x1={model.x(hp.ts)}
              x2={model.x(hp.ts)}
              y1={PAD.t}
              y2={baseY}
              stroke="var(--chart-axis)"
              strokeDasharray="3 3"
            />
            {series.map((s) => {
              const v = hp[s.key];
              return v == null ? null : (
                <circle
                  key={s.key}
                  cx={model.x(hp.ts)}
                  cy={model.y(v)}
                  r="3.5"
                  fill={s.color}
                  stroke="var(--chart-surface)"
                  strokeWidth="1.5"
                />
              );
            })}
          </g>
        )}
      </svg>
      <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
        {series.map((s) => (
          <li key={s.key} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-2 w-2 rounded-full"
              style={{ background: s.color }}
            />
            {s.label}
          </li>
        ))}
      </ul>
      {hp && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-lg border border-slate-200 bg-surface/95 px-2.5 py-1.5 text-xs shadow-(--shadow-card)"
          style={{ left: `${Math.min(70, Math.max(2, (model.x(hp.ts) / W) * 100 - 8))}%` }}
        >
          <p className="font-medium text-ink">
            {new Date(hp.ts).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'medium' })}
          </p>
          {series.map((s) => (
            <p key={s.key} className="flex items-center gap-1.5 text-slate-700">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full"
                style={{ background: s.color }}
              />
              {s.label}:{' '}
              <span className="font-semibold">
                {hp[s.key] == null ? '-' : format(hp[s.key] as number)}
              </span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
