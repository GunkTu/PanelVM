import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Database,
  Eye,
  FolderOpen,
  Globe,
  LayoutDashboard,
  Network,
  Package,
  Rocket,
  Server,
  Settings2,
  SquareTerminal,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  Badge,
  Gauge,
  PageHeader,
  SectionTitle,
  Skeleton,
  TimeChart,
  type BadgeTone,
  type ChartPoint,
} from '../../components';
import { api } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import type { Vm } from '../../lib/types';
import { useVmId } from '../layout/useVmId';

interface Mon {
  host: string;
  os: string;
  uptimeSeconds: number;
  load: [number, number, number];
  cpus: number;
  cpuPercent: number | null;
  mem: { totalBytes: number; usedBytes: number; swapTotalBytes: number; swapUsedBytes: number };
  disks: { mount: string; totalBytes: number; usedBytes: number; percent: number }[];
  net: { rxBps: number; txBps: number };
}
interface Hist {
  points: ChartPoint[];
}
interface Stats {
  domains: { domain: string; views: number; s5xx: number }[];
  series: ChartPoint[];
}
interface SiteLite {
  id: string;
  domain: string;
  kind: 'laravel' | 'php' | 'static';
  webServer: 'nginx' | 'apache';
}
interface TaskLite {
  kind: 'cron' | 'worker' | 'app';
  name: string;
  state: string;
}
interface SoftwareLite {
  items: { id: string; title: string; installed: boolean; version: string | null }[];
  php: { versions: { version: string; installed: boolean }[] };
}

const num = (n: number) => n.toLocaleString('id-ID');
const rate = (v: number) => `${formatBytes(v)}/s`;

function uptimeText(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d ? `${d} hari ${h} jam` : `${h} jam ${Math.floor((s % 3600) / 60)} menit`;
}

function Panel({
  title,
  icon,
  to,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  to?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="card p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <span
            aria-hidden="true"
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100"
          >
            {icon}
          </span>
          {title}
        </h2>
        {to && (
          <Link to={to} className="text-xs font-medium text-info-fg hover:underline">
            Lihat semua
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

function GaugeCard({
  label,
  percent,
  sub,
}: {
  label: string;
  percent: number | null;
  sub: string;
}) {
  return (
    <div className="card flex items-center gap-4 p-5">
      {percent === null ? (
        <p className="h-24 w-24 shrink-0 text-center text-2xl leading-[6rem] font-semibold text-ink">
          -
        </p>
      ) : (
        <Gauge percent={percent} label={label} />
      )}
      <div className="min-w-0">
        <p className="text-sm font-medium text-slate-600">{label}</p>
        <p className="mt-0.5 truncate text-xs text-slate-500">{sub}</p>
      </div>
    </div>
  );
}

/**
 * Kecepatan jaringan saat ini. Sengaja bukan gauge persen: kapasitas jalur tidak diketahui, jadi tidak ada angka
 * "penuh". (Gauge "beban terhadap inti" dulu ada di sini, tetapi di CT yang terbaca adalah load average host sehingga
 * hampir selalu 100%; kondisi CPU yang sebenarnya ada di kartu CPU.)
 */
function NetCard({ net }: { net: { rxBps: number; txBps: number } | null }) {
  return (
    <div className="card flex items-center gap-4 p-5">
      <span
        aria-hidden="true"
        className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500"
      >
        <Network className="h-7 w-7" />
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-slate-600">Jaringan</p>
        {net ? (
          <div className="mt-0.5 text-sm text-slate-600">
            <p className="truncate">
              <span aria-hidden="true">↓ </span>
              <span className="sr-only">Masuk </span>
              <span className="font-semibold text-ink">{rate(net.rxBps)}</span>
            </p>
            <p className="truncate">
              <span aria-hidden="true">↑ </span>
              <span className="sr-only">Keluar </span>
              <span className="font-semibold text-ink">{rate(net.txBps)}</span>
            </p>
          </div>
        ) : (
          <p className="mt-0.5 truncate text-xs text-slate-500">Tidak ada data</p>
        )}
      </div>
    </div>
  );
}

const TILES: { key: keyof Vm['modules']; to: string; label: string; icon: LucideIcon }[] = [
  { key: 'terminal', to: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { key: 'files', to: 'files', label: 'File Manager', icon: FolderOpen },
  { key: 'sites', to: 'websites', label: 'Website', icon: Globe },
  { key: 'database', to: 'databases', label: 'Database', icon: Database },
  { key: 'software', to: 'software', label: 'Aplikasi', icon: Package },
  { key: 'monitoring', to: 'monitoring', label: 'Monitoring', icon: Activity },
  { key: 'previews', to: 'previews', label: 'Preview Web', icon: Eye },
  { key: 'services', to: 'services', label: 'Service', icon: Settings2 },
];

/** Ringkasan satu VM: kondisi sumber daya, situs dan aplikasi, statistik pengunjung, peringatan, dan akses cepat. */
export function OverviewPage() {
  const vmId = useVmId();
  const base = `/api/vms/${vmId}`;
  const vm = useQuery({ queryKey: ['vm', vmId], queryFn: () => api<Vm>(base) });
  const mods = vm.data?.modules;
  const online = vm.data?.status !== 'offline';

  const mon = useQuery({
    queryKey: ['monitoring', vmId],
    enabled: !!mods?.monitoring && online,
    refetchInterval: 15_000,
    retry: 1,
    queryFn: () => api<Mon>(`${base}/monitoring`),
  });
  const hist = useQuery({
    queryKey: ['mon-history', vmId, '1h'],
    enabled: !!mods?.monitoring,
    refetchInterval: 60_000,
    queryFn: () => api<Hist>(`${base}/monitoring/history?range=1h`),
  });
  const stats = useQuery({
    queryKey: ['webstats', vmId, '24h'],
    enabled: !!mods?.sites,
    refetchInterval: 60_000,
    queryFn: () => api<Stats>(`${base}/webstats?range=24h`),
  });
  const sites = useQuery({
    queryKey: ['sites', vmId],
    enabled: !!mods?.sites && online,
    retry: false,
    queryFn: () => api<{ items: SiteLite[] }>(`${base}/sites`),
  });
  const tasks = useQuery({
    queryKey: ['tasks', vmId],
    enabled: !!mods?.sites && online,
    retry: false,
    refetchInterval: 30_000,
    queryFn: () => api<{ items: TaskLite[] }>(`${base}/tasks`),
  });
  const software = useQuery({
    queryKey: ['software', vmId],
    enabled: !!mods?.software && online,
    retry: false,
    staleTime: 10 * 60_000,
    queryFn: () => api<SoftwareLite>(`${base}/software`),
  });

  const m = mon.data;
  const memPct = m && m.mem.totalBytes > 0 ? (m.mem.usedBytes / m.mem.totalBytes) * 100 : null;
  const root = m?.disks.find((d) => d.mount === '/') ?? m?.disks[0];

  const totals = stats.data && {
    views: stats.data.domains.reduce((s, d) => s + d.views, 0),
    s5xx: stats.data.domains.reduce((s, d) => s + d.s5xx, 0),
  };
  const apps = (tasks.data?.items ?? []).filter((t) => t.kind === 'app');
  const workers = (tasks.data?.items ?? []).filter((t) => t.kind === 'worker');
  const crons = (tasks.data?.items ?? []).filter((t) => t.kind === 'cron');
  const bad = [...apps, ...workers].filter((t) => t.state !== 'active' && t.state !== 'unknown');

  // Peringatan yang perlu perhatian, dari data yang sudah ada (tanpa pengecekan tambahan ke VM).
  const alerts: { tone: BadgeTone; text: string }[] = [];
  if (vm.data?.status === 'offline')
    alerts.push({
      tone: 'error',
      text: 'VM tidak bisa dijangkau lewat SSH. Periksa apakah VM menyala.',
    });
  if (root && root.percent >= 85)
    alerts.push({
      tone: root.percent >= 95 ? 'error' : 'warning',
      text: `Disk ${root.mount} terpakai ${root.percent}%. Hapus file yang tidak dipakai atau tambah ukuran disk.`,
    });
  if (memPct !== null && memPct >= 90)
    alerts.push({
      tone: 'warning',
      text: `Memori terpakai ${Math.round(memPct)}%. Pertimbangkan menambah RAM.`,
    });
  for (const t of bad)
    alerts.push({
      tone: 'error',
      text: `${t.kind === 'app' ? 'Aplikasi' : 'Worker'} "${t.name}" tidak berjalan.`,
    });
  if (totals && totals.s5xx > 0)
    alerts.push({
      tone: 'warning',
      text: `${num(totals.s5xx)} error server (5xx) dalam 24 jam. Lihat log situs di menu Statistik Web.`,
    });

  const installed = [
    ...(software.data?.items.filter((i) => i.installed) ?? []).map((i) => ({
      key: i.id,
      label: i.title,
      version: i.version,
    })),
    ...(software.data?.php.versions.filter((v) => v.installed) ?? []).map((v) => ({
      key: `php${v.version}`,
      label: 'PHP',
      version: v.version,
    })),
  ];

  const tiles = TILES.filter((t) => mods?.[t.key]);

  return (
    <div>
      <PageHeader
        icon={<LayoutDashboard className="h-5 w-5" />}
        title={vm.data ? vm.data.name : 'Ringkasan'}
        description={
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
            {vm.data && (
              <Badge
                tone={
                  vm.data.status === 'online'
                    ? 'success'
                    : vm.data.status === 'offline'
                      ? 'error'
                      : 'neutral'
                }
                dot
              >
                {vm.data.status === 'online'
                  ? 'Online'
                  : vm.data.status === 'offline'
                    ? 'Offline'
                    : 'Belum dicek'}
              </Badge>
            )}
            {vm.data && <span className="font-mono text-xs">{vm.data.host}</span>}
            {m && <span>{m.os}</span>}
            {m && <span>menyala {uptimeText(m.uptimeSeconds)}</span>}
          </span>
        }
      />

      {vm.isLoading && <Skeleton className="h-32 rounded-(--radius-card)" />}

      {mods?.monitoring && (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {mon.isLoading ? (
            [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-32 rounded-(--radius-card)" />)
          ) : (
            <>
              <GaugeCard
                label="CPU"
                percent={m?.cpuPercent ?? null}
                sub={m ? `${m.cpus} inti · beban ${m.load[0].toFixed(2)}` : 'Tidak ada data'}
              />
              <GaugeCard
                label="Memori"
                percent={memPct}
                sub={
                  m
                    ? `${formatBytes(m.mem.usedBytes)} / ${formatBytes(m.mem.totalBytes)}`
                    : 'Tidak ada data'
                }
              />
              <GaugeCard
                label={`Disk ${root?.mount ?? ''}`}
                percent={root?.percent ?? null}
                sub={
                  root
                    ? `${formatBytes(root.usedBytes)} / ${formatBytes(root.totalBytes)}`
                    : 'Tidak ada data'
                }
              />
              <NetCard net={m?.net ?? null} />
            </>
          )}
        </div>
      )}

      <div className="mt-6 grid gap-4 lg:grid-cols-2 xl:grid-cols-4">
        <Panel
          title="Peringatan"
          icon={
            alerts.length ? (
              <TriangleAlert className="h-4 w-4 text-amber-600" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-green-600" />
            )
          }
        >
          {alerts.length === 0 ? (
            <p className="text-sm text-green-800">Semua normal. Tidak ada yang perlu ditangani.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {alerts.map((a, i) => (
                <li key={i} className="flex items-start gap-2 text-sm text-slate-700">
                  <Badge tone={a.tone} dot>
                    {a.tone === 'error' ? 'Penting' : 'Perhatian'}
                  </Badge>
                  <span className="min-w-0">{a.text}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {mods?.sites && (
          <Panel
            title="Situs web"
            icon={<Globe className="h-4 w-4 text-ink" />}
            to={`/vms/${vmId}/websites`}
          >
            {sites.isLoading ? (
              <Skeleton className="h-16" />
            ) : (
              <>
                <p className="text-3xl font-semibold text-ink">{sites.data?.items.length ?? 0}</p>
                <p className="mt-1 text-xs text-slate-500">
                  {sites.data?.items.filter((s) => s.webServer === 'nginx').length ?? 0} Nginx ·{' '}
                  {sites.data?.items.filter((s) => s.webServer === 'apache').length ?? 0} Apache
                </p>
                <ul className="mt-3 flex flex-col gap-1 text-sm">
                  {(sites.data?.items ?? []).slice(0, 4).map((s) => (
                    <li key={s.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">{s.domain}</span>
                      <Badge tone="info">
                        {s.kind === 'laravel' ? 'Laravel' : s.kind === 'php' ? 'PHP' : 'Statis'}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Panel>
        )}

        {mods?.sites && (
          <Panel
            title="Aplikasi dan proses"
            icon={<Rocket className="h-4 w-4 text-ink" />}
            to={`/vms/${vmId}/websites?tab=node`}
          >
            {tasks.isLoading ? (
              <Skeleton className="h-16" />
            ) : (
              <dl className="grid grid-cols-3 gap-2 text-center">
                <div>
                  <dt className="text-xs text-slate-500">App</dt>
                  <dd className="text-2xl font-semibold text-ink">{apps.length}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Worker</dt>
                  <dd className="text-2xl font-semibold text-ink">{workers.length}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Cron</dt>
                  <dd className="text-2xl font-semibold text-ink">{crons.length}</dd>
                </div>
              </dl>
            )}
          </Panel>
        )}

        {mods?.sites && (
          <Panel
            title="Kunjungan 24 jam"
            icon={<BarChart3 className="h-4 w-4 text-ink" />}
            to={`/vms/${vmId}/webstats`}
          >
            {stats.isLoading ? (
              <Skeleton className="h-16" />
            ) : (
              <>
                <p className="text-3xl font-semibold text-ink">{num(totals?.views ?? 0)}</p>
                <p className="mt-1 text-xs text-slate-500">tampilan halaman di semua situs</p>
                {(stats.data?.domains.length ?? 0) > 0 && (
                  <ul className="mt-3 flex flex-col gap-1 text-sm">
                    {[...(stats.data?.domains ?? [])]
                      .sort((a, b) => b.views - a.views)
                      .slice(0, 3)
                      .map((d) => (
                        <li key={d.domain} className="flex items-center justify-between gap-2">
                          <span className="truncate">{d.domain}</span>
                          <span className="font-medium text-ink">{num(d.views)}</span>
                        </li>
                      ))}
                  </ul>
                )}
              </>
            )}
          </Panel>
        )}
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        {mods?.monitoring && (
          <section className="card p-4">
            <h2 className="mb-2 text-sm font-semibold text-ink">
              Lalu lintas jaringan (1 jam terakhir)
            </h2>
            <TimeChart
              label="Grafik lalu lintas jaringan"
              points={hist.data?.points ?? []}
              format={rate}
              emptyText="Belum ada data riwayat. Pengumpul metrik mengambil data tiap menit."
              series={[
                { key: 'netRx', label: 'Masuk', color: '#15803d', area: true },
                { key: 'netTx', label: 'Keluar', color: '#f5b700' },
              ]}
            />
          </section>
        )}
        {mods?.sites && (
          <section className="card p-4">
            <h2 className="mb-2 text-sm font-semibold text-ink">
              Tampilan halaman (24 jam terakhir)
            </h2>
            <TimeChart
              label="Grafik tampilan halaman"
              points={stats.data?.series ?? []}
              format={num}
              emptyText="Belum ada data kunjungan. Statistik dibaca dari access log situs."
              series={[
                { key: 'views', label: 'Tampilan halaman', color: 'var(--chart-ink)', area: true },
              ]}
            />
          </section>
        )}
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        {mods?.software && (
          <section className="card p-5 lg:col-span-2">
            <SectionTitle
              action={
                <Link
                  to={`/vms/${vmId}/software`}
                  className="text-xs font-medium text-info-fg hover:underline"
                >
                  Kelola
                </Link>
              }
            >
              Perangkat lunak terpasang
            </SectionTitle>
            {software.isLoading ? (
              <Skeleton className="h-16" />
            ) : installed.length === 0 ? (
              <p className="text-sm text-slate-500">
                Belum ada yang terpasang lewat panel. Buka menu Aplikasi untuk memasang Nginx, PHP,
                database, dan lainnya.
              </p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {installed.map((i) => (
                  <li
                    key={i.key}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1.5 text-sm text-slate-700"
                  >
                    <Server aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />
                    {i.label}
                    {i.version && (
                      <span className="text-xs text-slate-500">{i.version.split(/[-+~]/)[0]}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
        <section className="card p-5">
          <SectionTitle>Akses cepat</SectionTitle>
          <ul className="grid grid-cols-2 gap-2">
            {tiles.map((t) => (
              <li key={t.key}>
                <Link
                  to={`/vms/${vmId}/${t.to}`}
                  className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-ink transition-colors hover:border-navy hover:bg-slate-50"
                >
                  <t.icon aria-hidden="true" className="h-4 w-4" />
                  {t.label}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
