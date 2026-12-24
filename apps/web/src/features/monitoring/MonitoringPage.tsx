import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  Clock,
  Cpu,
  Gauge as LoadIcon,
  HardDrive,
  MemoryStick,
  Network,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Gauge,
  PageHeader,
  ProgressBar,
  SectionTitle,
  Skeleton,
  Table,
  Tabs,
  TimeChart,
  type ChartPoint,
} from '../../components';
import { api } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { useVmId } from '../layout/useVmId';

interface Proc {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  command: string;
}
interface Monitoring {
  host: string;
  kernel: string;
  os: string;
  uptimeSeconds: number;
  load: [number, number, number];
  cpus: number;
  cpuPercent: number | null;
  mem: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
  };
  disks: {
    filesystem: string;
    mount: string;
    totalBytes: number;
    usedBytes: number;
    percent: number;
  }[];
  top: Proc[];
  topMem: Proc[];
  net: {
    rxBps: number;
    txBps: number;
    ifaces: { name: string; rxBps: number; txBps: number; rxTotal: number; txTotal: number }[];
  };
  diskIo: { readBps: number; writeBps: number; iops: number };
  ports: { local: string; process: string }[];
  collectedAt: number;
}
interface History {
  range: string;
  bucketSec: number;
  intervalSec: number;
  retentionDays: number;
  points: ChartPoint[];
}

type Range = 'live' | '1h' | '6h' | '24h' | '5d';
const RANGE_ITEMS: { key: Range; label: string }[] = [
  { key: 'live', label: 'Realtime' },
  { key: '1h', label: '1 jam' },
  { key: '6h', label: '6 jam' },
  { key: '24h', label: '24 jam' },
  { key: '5d', label: '5 hari' },
];
const LIVE_REFRESH_MS = 5000;
const IDLE_REFRESH_MS = 30_000;
const LIVE_POINTS = 60;

const pct = (v: number) => `${Math.round(v)}%`;
const rate = (v: number) => `${formatBytes(v)}/s`;
const load = (v: number) => v.toFixed(2);

function uptimeText(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [d ? `${d} hari` : '', h ? `${h} jam` : '', `${m} menit`].filter(Boolean).join(' ');
}

function StatCard({
  title,
  icon,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="card p-5">
      <h2 className="flex items-center gap-2 text-sm font-medium text-slate-600">
        <span
          aria-hidden="true"
          className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-ink"
        >
          {icon}
        </span>
        {title}
      </h2>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card p-4">
      <h3 className="mb-2 text-sm font-semibold text-ink">{title}</h3>
      {children}
    </div>
  );
}

const procColumns = [
  { header: 'PID', render: (t: Proc) => t.pid },
  { header: 'User', render: (t: Proc) => t.user },
  { header: 'CPU %', render: (t: Proc) => t.cpu },
  { header: 'Mem %', render: (t: Proc) => t.mem },
  {
    header: 'Perintah',
    render: (t: Proc) => <span className="font-mono text-xs">{t.command}</span>,
  },
];

export function MonitoringPage() {
  const vmId = useVmId();
  const [range, setRange] = useState<Range>('live');
  const live = range === 'live';

  const now = useQuery({
    queryKey: ['monitoring', vmId],
    refetchInterval: live ? LIVE_REFRESH_MS : IDLE_REFRESH_MS,
    retry: 1,
    queryFn: () => api<Monitoring>(`/api/vms/${vmId}/monitoring`),
  });
  const hist = useQuery({
    queryKey: ['mon-history', vmId, range],
    enabled: !live,
    refetchInterval: 60_000,
    queryFn: () => api<History>(`/api/vms/${vmId}/monitoring/history?range=${range}`),
  });

  // Titik realtime: dikumpulkan di browser dari tiap pembacaan (maks. 60 titik terakhir, tidak disimpan).
  const [livePoints, setLivePoints] = useState<ChartPoint[]>([]);
  const lastTs = useRef(0);
  const data = now.data;
  useEffect(() => {
    if (!data || data.collectedAt === lastTs.current) return;
    lastTs.current = data.collectedAt;
    const memPct = data.mem.totalBytes > 0 ? (data.mem.usedBytes / data.mem.totalBytes) * 100 : 0;
    const swapPct =
      data.mem.swapTotalBytes > 0 ? (data.mem.swapUsedBytes / data.mem.swapTotalBytes) * 100 : 0;
    const p: ChartPoint = {
      ts: data.collectedAt,
      cpu: data.cpuPercent,
      mem: memPct,
      swap: swapPct,
      load1: data.load[0],
      load5: data.load[1],
      load15: data.load[2],
      netRx: data.net.rxBps,
      netTx: data.net.txBps,
      diskRead: data.diskIo.readBps,
      diskWrite: data.diskIo.writeBps,
    };
    setLivePoints((prev) => [...prev, p].slice(-LIVE_POINTS));
  }, [data]);

  const points: ChartPoint[] = useMemo(
    () => (live ? livePoints : (hist.data?.points ?? [])),
    [live, livePoints, hist.data],
  );
  const chartsLoading = live ? livePoints.length < 2 && now.isLoading : hist.isLoading;
  const emptyText = live
    ? 'Mengumpulkan data realtime...'
    : 'Belum ada data. Pengumpul metrik mengambil data tiap menit; grafik terisi setelah beberapa menit.';

  const memPct =
    data && data.mem.totalBytes > 0 ? (data.mem.usedBytes / data.mem.totalBytes) * 100 : 0;
  const rootDisk = data?.disks.find((d) => d.mount === '/') ?? data?.disks[0];
  const ports = useMemo(() => {
    const seen = new Set<string>();
    return (data?.ports ?? []).filter((p) => (seen.has(p.local) ? false : seen.add(p.local)));
  }, [data]);

  return (
    <div>
      <PageHeader
        icon={<Activity className="h-5 w-5" />}
        title="Monitoring"
        description={
          data
            ? `${data.host} · ${data.os} · kernel ${data.kernel}`
            : 'Pemakaian CPU, memori, disk, dan jaringan VM.'
        }
        actions={
          <Tabs<Range>
            label="Rentang waktu"
            items={RANGE_ITEMS}
            value={range}
            onChange={setRange}
          />
        }
      />

      <p className="-mt-3 mb-4 text-xs text-slate-500" aria-live="polite">
        {live
          ? `Realtime: diperbarui tiap ${LIVE_REFRESH_MS / 1000} detik selama halaman terbuka.`
          : hist.data
            ? `Riwayat dirata-ratakan per ${hist.data.bucketSec >= 60 ? `${hist.data.bucketSec / 60} menit` : `${hist.data.bucketSec} detik`}. Data diambil tiap ${hist.data.intervalSec} detik dan disimpan ${hist.data.retentionDays} hari.`
            : 'Memuat riwayat...'}
      </p>

      {now.error && !data && (
        <p
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          {now.error.message}
        </p>
      )}
      {now.isLoading && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-44 rounded-(--radius-card)" />
          ))}
        </div>
      )}

      {data && (
        <>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <StatCard title={`CPU (${data.cpus} inti)`} icon={<Cpu className="h-4 w-4" />}>
              <div className="flex items-center gap-4">
                {data.cpuPercent === null ? (
                  <p className="text-2xl font-semibold text-ink">-</p>
                ) : (
                  <Gauge percent={data.cpuPercent} label="Penggunaan CPU" />
                )}
                <div className="min-w-0 text-xs text-slate-500">
                  <p>Beban 1 menit</p>
                  <p className="text-lg font-semibold text-ink">{data.load[0].toFixed(2)}</p>
                  <p className="mt-1">{data.diskIo.iops} IOPS</p>
                </div>
              </div>
            </StatCard>
            <StatCard title="Memori" icon={<MemoryStick className="h-4 w-4" />}>
              <div className="flex items-center gap-4">
                <Gauge percent={memPct} label="Penggunaan memori" />
                <div className="min-w-0 text-xs text-slate-500">
                  <p className="text-sm font-semibold text-ink">
                    {formatBytes(data.mem.usedBytes)}
                  </p>
                  <p>dari {formatBytes(data.mem.totalBytes)}</p>
                  {data.mem.swapTotalBytes > 0 && (
                    <p className="mt-1">
                      Swap {formatBytes(data.mem.swapUsedBytes)} /{' '}
                      {formatBytes(data.mem.swapTotalBytes)}
                    </p>
                  )}
                </div>
              </div>
            </StatCard>
            <StatCard
              title={`Disk ${rootDisk?.mount ?? ''}`}
              icon={<HardDrive className="h-4 w-4" />}
            >
              {rootDisk ? (
                <div className="flex items-center gap-4">
                  <Gauge percent={rootDisk.percent} label={`Disk ${rootDisk.mount}`} />
                  <div className="min-w-0 text-xs text-slate-500">
                    <p className="text-sm font-semibold text-ink">
                      {formatBytes(rootDisk.usedBytes)}
                    </p>
                    <p>dari {formatBytes(rootDisk.totalBytes)}</p>
                    <p className="mt-1">
                      Baca {rate(data.diskIo.readBps)} · tulis {rate(data.diskIo.writeBps)}
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-slate-500">Tidak ada data disk.</p>
              )}
            </StatCard>
            <StatCard title="Jaringan & uptime" icon={<Network className="h-4 w-4" />}>
              <p className="text-sm text-slate-600">
                ↓ <span className="font-semibold text-ink">{rate(data.net.rxBps)}</span> · ↑{' '}
                <span className="font-semibold text-ink">{rate(data.net.txBps)}</span>
              </p>
              <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500">
                <Clock aria-hidden="true" className="h-3.5 w-3.5" />
                Menyala {uptimeText(data.uptimeSeconds)}
              </p>
              {data.load[0] > data.cpus && (
                <p className="mt-2">
                  <Badge tone="warning" dot>
                    Beban melebihi jumlah inti CPU
                  </Badge>
                </p>
              )}
            </StatCard>
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            {chartsLoading ? (
              [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-60 rounded-(--radius-card)" />)
            ) : (
              <>
                <ChartCard title="CPU (%)">
                  <TimeChart
                    label="Grafik penggunaan CPU"
                    points={points}
                    yMax={100}
                    format={pct}
                    emptyText={emptyText}
                    series={[{ key: 'cpu', label: 'CPU', color: 'var(--chart-ink)', area: true }]}
                  />
                </ChartCard>
                <ChartCard title="Memori dan swap (%)">
                  <TimeChart
                    label="Grafik penggunaan memori"
                    points={points}
                    yMax={100}
                    format={pct}
                    emptyText={emptyText}
                    series={[
                      { key: 'mem', label: 'Memori', color: '#0284c7', area: true },
                      { key: 'swap', label: 'Swap', color: '#7c3aed' },
                    ]}
                  />
                </ChartCard>
                <ChartCard title="Beban rata-rata">
                  <TimeChart
                    label="Grafik beban rata-rata"
                    points={points}
                    format={load}
                    emptyText={emptyText}
                    series={[
                      { key: 'load1', label: '1 menit', color: '#0284c7' },
                      { key: 'load5', label: '5 menit', color: '#15803d' },
                      { key: 'load15', label: '15 menit', color: '#7c3aed' },
                    ]}
                  />
                </ChartCard>
                <ChartCard title="Lalu lintas jaringan">
                  <TimeChart
                    label="Grafik lalu lintas jaringan"
                    points={points}
                    format={rate}
                    emptyText={emptyText}
                    series={[
                      { key: 'netRx', label: 'Masuk (download)', color: '#15803d', area: true },
                      { key: 'netTx', label: 'Keluar (upload)', color: '#f5b700' },
                    ]}
                  />
                </ChartCard>
                <ChartCard title="Disk I/O">
                  <TimeChart
                    label="Grafik disk I/O"
                    points={points}
                    format={rate}
                    emptyText={emptyText}
                    series={[
                      { key: 'diskRead', label: 'Baca', color: '#db2777' },
                      { key: 'diskWrite', label: 'Tulis', color: '#0d9488' },
                    ]}
                  />
                </ChartCard>
              </>
            )}
          </div>

          <div className="mt-8">
            <SectionTitle>Disk dan partisi</SectionTitle>
            <Table
              rows={data.disks}
              rowKey={(d) => d.mount}
              emptyMessage="Tidak ada data disk dari VM."
              columns={[
                {
                  header: 'Mount',
                  render: (d) => <span className="font-mono text-xs">{d.mount}</span>,
                },
                {
                  header: 'Perangkat',
                  render: (d) => <span className="font-mono text-xs">{d.filesystem}</span>,
                },
                {
                  header: 'Penggunaan',
                  render: (d) => (
                    <div className="min-w-40">
                      <ProgressBar percent={d.percent} label={`Disk ${d.mount}`} />
                    </div>
                  ),
                },
                { header: '', render: (d) => `${d.percent}%` },
                {
                  header: 'Terpakai',
                  render: (d) => `${formatBytes(d.usedBytes)} / ${formatBytes(d.totalBytes)}`,
                },
              ]}
            />
          </div>

          <div className="mt-8 grid gap-6 xl:grid-cols-2">
            <div>
              <SectionTitle>Proses teratas (CPU)</SectionTitle>
              <Table
                rows={data.top}
                rowKey={(t) => `c${t.pid}`}
                emptyMessage="Data proses tidak tersedia."
                columns={procColumns}
              />
            </div>
            <div>
              <SectionTitle>Proses teratas (memori)</SectionTitle>
              <Table
                rows={data.topMem}
                rowKey={(t) => `m${t.pid}`}
                emptyMessage="Data proses tidak tersedia."
                columns={procColumns}
              />
            </div>
          </div>

          <div className="mt-8 grid gap-6 xl:grid-cols-2">
            <div>
              <SectionTitle>Antarmuka jaringan</SectionTitle>
              <Table
                rows={data.net.ifaces}
                rowKey={(i) => i.name}
                emptyMessage="Tidak ada antarmuka jaringan."
                columns={[
                  {
                    header: 'Nama',
                    render: (i) => <span className="font-mono text-xs">{i.name}</span>,
                  },
                  { header: 'Masuk', render: (i) => rate(i.rxBps) },
                  { header: 'Keluar', render: (i) => rate(i.txBps) },
                  { header: 'Total masuk', render: (i) => formatBytes(i.rxTotal) },
                  { header: 'Total keluar', render: (i) => formatBytes(i.txTotal) },
                ]}
              />
            </div>
            <div>
              <SectionTitle>Port yang mendengarkan</SectionTitle>
              <Table
                rows={ports}
                rowKey={(p) => p.local}
                emptyMessage="Tidak ada data port (perintah ss belum tersedia di VM)."
                columns={[
                  {
                    header: 'Alamat',
                    render: (p) => <span className="font-mono text-xs">{p.local}</span>,
                  },
                  { header: 'Proses', render: (p) => p.process || '-' },
                ]}
              />
            </div>
          </div>
          <p className="mt-6 flex items-center gap-1.5 text-xs text-slate-500">
            <LoadIcon aria-hidden="true" className="h-3.5 w-3.5" />
            Data grafik riwayat dikumpulkan di server panel dan dihapus otomatis setelah masa simpan
            berakhir.
          </p>
        </>
      )}
    </div>
  );
}
