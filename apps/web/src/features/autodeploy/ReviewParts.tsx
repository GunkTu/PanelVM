import { Badge, Card, SectionTitle } from '../../components';
import { depLabel, depTone, type DepView } from './autoDeployApi';

/**
 * Bagian tinjauan yang sama untuk Deploy Otomatis dan Perbarui: dependensi yang diperiksa di VM, daftar langkah,
 * peringatan, dan hal yang menghalangi.
 */
export function DepsCard({
  deps,
  steps,
  os,
}: {
  deps: DepView[];
  steps: string[];
  /** Nama OS VM (mis. "Debian GNU/Linux 12"), ditampilkan di judul. */
  os?: string;
}) {
  return (
    <Card>
      <SectionTitle>Dependensi di VM ini{os ? ` (${os})` : ''}</SectionTitle>
      {deps.length === 0 ? (
        <p className="text-sm text-slate-500">Tidak ada dependensi yang perlu diperiksa.</p>
      ) : (
        <ul className="divide-y divide-slate-200">
          {deps.map((d) => (
            <li
              key={d.id}
              className="grid items-center gap-x-3 gap-y-1 py-2 sm:grid-cols-[16rem_7.5rem_1fr]"
            >
              <span className="font-medium text-ink">{d.label}</span>
              <span>
                <Badge tone={depTone[d.state]} dot>
                  {depLabel[d.state]}
                </Badge>
              </span>
              <span className="text-sm text-slate-500">{d.detail}</span>
            </li>
          ))}
        </ul>
      )}
      {steps.length > 0 && (
        <>
          <p className="mt-4 mb-1 text-sm font-medium text-slate-700">Yang akan dikerjakan</p>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
            {steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}

export function WarningsBox({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div
      role="status"
      className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
    >
      <p className="font-semibold">Perhatian</p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {items.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </div>
  );
}

export function BlockersBox({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div
      role="alert"
      className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
    >
      <p className="font-semibold">{title}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {items.map((b) => (
          <li key={b}>{b}</li>
        ))}
      </ul>
    </div>
  );
}
