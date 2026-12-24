import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, Eye, Gauge, Globe, RefreshCw, TriangleAlert, Users, Wifi } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  PageHeader,
  SectionTitle,
  Skeleton,
  Table,
  Tabs,
  TimeChart,
  useToast,
  type ChartPoint,
} from '../../components';
import { api } from '../../lib/api';
import { formatBytes, formatTime } from '../../lib/format';
import { useVmId } from '../layout/useVmId';

type Range = '6h' | '24h' | '5d';
const RANGES: { key: Range; label: string }[] = [
  { key: '6h', label: '6 jam' },
  { key: '24h', label: '24 jam' },
  { key: '5d', label: '5 hari' },
];

interface Totals {
  views: number;
  requests: number;
  bots: number;
  uniques: number;
  bytes: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
}
interface DomainSummary extends Totals {
  domain: string;
  kind: 'site' | 'app';
  siteId: string | null;
  errors: number;
  lastCollectedAt: number | null;
}
interface Overview {
  intervalSec: number;
  retentionDays: number;
  domains: DomainSummary[];
  series: ChartPoint[];
}
interface Detail {
  domain: string;
  kind: 'site' | 'app';
  siteId: string | null;
  siteKind: 'laravel' | 'php' | 'static' | null;
  webServer: 'nginx' | 'apache';
  lastCollectedAt: number | null;
  totals: Totals;
  series: ChartPoint[];
  topUrls: { key: string; hits: number }[];
  topRefs: { key: string; hits: number }[];
  topIps: { key: string; hits: number }[];
}

const num = (n: number) => n.toLocaleString('id-ID');
const PRIVATE_IP = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/;

function Kpi({
  icon,
  label,
  value,
  hint,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="card p-4">
      <p className="flex items-center gap-2 text-xs font-medium text-slate-500">
        <span
          aria-hidden="true"
          className="flex h-6 w-6 items-center justify-center rounded-lg bg-slate-100 text-ink"
        >
          {icon}
        </span>
        {label}
      </p>
      <p className="mt-2 text-2xl font-semibold text-ink">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

type LogType = 'access' | 'error' | 'laravel';

/** Log respons situs: N baris terakhir access log, error log, atau laravel.log, dengan penyaring teks. */
function LogPanel({ vmId, domain, laravel }: { vmId: string; domain: string; laravel: boolean }) {
  const [type, setType] = useState<LogType>('access');
  const [lines, setLines] = useState(200);
  const [filter, setFilter] = useState('');
  const [applied, setApplied] = useState('');
  const log = useQuery({
    queryKey: ['webstats-log', vmId, domain, type, lines, applied],
    retry: false,
    queryFn: () =>
      api<{ path: string; missing: boolean; log: string }>(
        `/api/vms/${vmId}/webstats/logs?domain=${encodeURIComponent(domain)}&type=${type}&lines=${lines}&filter=${encodeURIComponent(applied)}`,
      ),
  });
  const items: { key: LogType; label: string }[] = [
    { key: 'access', label: 'Akses' },
    { key: 'error', label: 'Error' },
    ...(laravel ? [{ key: 'laravel' as const, label: 'Laravel' }] : []),
  ];
  return (
    <div className="mt-8">
      <SectionTitle>Log respons</SectionTitle>
      <div className="card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Tabs<LogType> label="Jenis log" items={items} value={type} onChange={setType} />
          <select
            aria-label="Jumlah baris"
            className="h-9 px-2 text-sm"
            value={lines}
            onChange={(e) => setLines(Number(e.target.value))}
          >
            {[100, 200, 500].map((n) => (
              <option key={n} value={n}>
                {n} baris
              </option>
            ))}
          </select>
          <form
            className="flex min-w-0 flex-1 gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setApplied(filter.trim());
            }}
          >
            <input
              aria-label="Saring log"
              placeholder="Saring teks (mis. 500, /api, 1.2.3.4)"
              maxLength={100}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="h-9 min-w-0 flex-1 rounded-lg border border-slate-300 px-3 text-sm"
            />
            <Button type="submit" variant="ghost" size="sm">
              Saring
            </Button>
          </form>
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className={`h-3.5 w-3.5 ${log.isFetching ? 'animate-spin' : ''}`} />}
            onClick={() => void log.refetch()}
          >
            Muat ulang
          </Button>
        </div>
        {log.error && (
          <p role="alert" className="mt-3 text-sm text-error-fg">
            {log.error.message}
          </p>
        )}
        {log.data?.missing && (
          <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
            Berkas log belum ada (<code>{log.data.path}</code>). Log dibuat saat situs menerima
            permintaan atau terjadi error.
          </p>
        )}
        {log.data && !log.data.missing && (
          <pre className="palette-light mt-3 max-h-96 overflow-auto rounded-xl bg-slate-900 p-3 text-xs leading-5 whitespace-pre-wrap text-slate-100">
            {log.data.log ||
              (applied ? 'Tidak ada baris yang cocok dengan penyaring.' : 'Log masih kosong.')}
          </pre>
        )}
      </div>
    </div>
  );
}

function TopTable({
  title,
  rows,
  empty,
}: {
  title: string;
  rows: { key: string; hits: number }[];
  empty: string;
}) {
  return (
    <div>
      <SectionTitle>{title}</SectionTitle>
      <Table
        rows={rows}
        rowKey={(r) => r.key}
        emptyMessage={empty}
        columns={[
          {
            header: 'Item',
            render: (r) => <span className="font-mono text-xs break-all">{r.key}</span>,
          },
          { header: 'Jumlah', render: (r) => num(r.hits) },
        ]}
      />
    </div>
  );
}

/** Statistik pengunjung per domain dari access log: tampilan halaman, pengunjung, bandwidth, status, dan daftar teratas. */
export function WebStatsPage() {
  const vmId = useVmId();
  const toast = useToast();
  const qc = useQueryClient();
  const [range, setRange] = useState<Range>('24h');
  const [selected, setSelected] = useState<string | null>(null);
  const base = `/api/vms/${vmId}/webstats`;

  const overview = useQuery({
    queryKey: ['webstats', vmId, range],
    refetchInterval: 60_000,
    queryFn: () => api<Overview>(`${base}?range=${range}`),
  });
  const detail = useQuery({
    queryKey: ['webstats-domain', vmId, selected, range],
    enabled: !!selected,
    refetchInterval: 60_000,
    queryFn: () =>
      api<Detail>(`${base}/domain?domain=${encodeURIComponent(selected!)}&range=${range}`),
  });
  const refresh = useMutation({
    mutationFn: () => api<{ processed: number }>(`${base}/refresh`, { method: 'POST', body: {} }),
    onSuccess: async (r) => {
      toast.show(
        'success',
        r.processed > 0
          ? `${num(r.processed)} baris log baru diproses.`
          : 'Tidak ada baris log baru.',
      );
      await qc.invalidateQueries({ queryKey: ['webstats', vmId] });
      await qc.invalidateQueries({ queryKey: ['webstats-domain', vmId] });
    },
    onError: (e: Error) => toast.show('error', e.message),
  });
  const rewrite = useMutation({
    mutationFn: (siteId: string) =>
      api(`/api/vms/${vmId}/sites/${siteId}/rewrite-config`, { method: 'POST', body: {} }),
    onSuccess: () =>
      toast.show(
        'success',
        'Konfigurasi situs diperbarui. Kunjungan baru akan mencatat IP pengunjung asli; data lama tetap IP lokal.',
      ),
    onError: (e: Error) =>
      toast.show(
        'error',
        `Konfigurasi situs gagal diperbarui otomatis: ${e.message} Coba lagi lewat tombol "Perbarui konfigurasi situs".`,
      ),
  });

  const data = overview.data;
  const active = selected ? detail.data : undefined;
  const series = selected ? (active?.series ?? []) : (data?.series ?? []);
  const totals: Totals | undefined = selected
    ? active?.totals
    : data && {
        views: data.domains.reduce((s, d) => s + d.views, 0),
        requests: data.domains.reduce((s, d) => s + d.requests, 0),
        bots: data.domains.reduce((s, d) => s + d.bots, 0),
        uniques: data.domains.reduce((s, d) => s + d.uniques, 0),
        bytes: data.domains.reduce((s, d) => s + d.bytes, 0),
        s2xx: data.domains.reduce((s, d) => s + d.s2xx, 0),
        s3xx: data.domains.reduce((s, d) => s + d.s3xx, 0),
        s4xx: data.domains.reduce((s, d) => s + d.s4xx, 0),
        s5xx: data.domains.reduce((s, d) => s + d.s5xx, 0),
      };
  const lastAt = selected
    ? active?.lastCollectedAt
    : data?.domains.reduce<number | null>(
        (m, d) => (d.lastCollectedAt && (!m || d.lastCollectedAt > m) ? d.lastCollectedAt : m),
        null,
      );
  const onlyPrivateIps =
    !!active && active.topIps.length > 0 && active.topIps.every((i) => PRIVATE_IP.test(i.key));
  // Perbarui otomatis SEKALI per situs (Nginx/Apache buatan panel) begitu terdeteksi log hanya berisi IP lokal.
  const autoSiteId = onlyPrivateIps && active?.siteId ? active.siteId : null;
  const mutateRewrite = rewrite.mutate;
  useEffect(() => {
    if (!autoSiteId) return;
    const key = `panelvm.realip.${autoSiteId}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, String(Date.now()));
    mutateRewrite(autoSiteId);
  }, [autoSiteId, mutateRewrite]);
  const empty =
    'Belum ada data. Log dibaca tiap beberapa menit; coba "Ambil data terbaru" setelah situs menerima kunjungan.';

  return (
    <div>
      <PageHeader
        icon={<BarChart3 className="h-5 w-5" />}
        title="Statistik Web"
        description="Jumlah kunjungan, pengunjung, dan bandwidth tiap situs, dihitung dari access log web server di VM."
        actions={
          <>
            <Tabs<Range> label="Rentang waktu" items={RANGES} value={range} onChange={setRange} />
            <Button
              variant="ghost"
              icon={<RefreshCw className={`h-4 w-4 ${refresh.isPending ? 'animate-spin' : ''}`} />}
              loading={refresh.isPending}
              onClick={() => refresh.mutate()}
            >
              Ambil data terbaru
            </Button>
          </>
        }
      />

      {overview.error && (
        <p
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          {overview.error.message}
        </p>
      )}
      {overview.isLoading && <Skeleton className="h-40 rounded-(--radius-card)" />}

      {data && data.domains.length === 0 && (
        <EmptyState
          icon={<Globe className="h-6 w-6" />}
          title="Belum ada situs atau aplikasi"
          description="Buat situs di menu Situs Web atau aplikasi di menu App Node/Python; statistiknya muncul di sini setelah ada kunjungan."
        />
      )}

      {data && data.domains.length > 0 && (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSelected(null)}
              className={`rounded-full border px-3.5 py-1.5 text-sm transition-colors ${selected === null ? 'border-navy bg-navy text-white' : 'border-slate-200 bg-surface text-slate-700 hover:border-navy'}`}
            >
              Semua domain
            </button>
            {data.domains.map((d) => (
              <button
                key={d.domain}
                type="button"
                onClick={() => setSelected(d.domain)}
                className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm transition-colors ${selected === d.domain ? 'border-navy bg-navy text-white' : 'border-slate-200 bg-surface text-slate-700 hover:border-navy'}`}
              >
                {d.domain}
                <span
                  className={`rounded-full px-1.5 text-xs ${selected === d.domain ? 'bg-white/20' : 'bg-slate-100'}`}
                >
                  {num(d.views)}
                </span>
              </button>
            ))}
          </div>

          {selected && detail.isLoading && <Skeleton className="h-40 rounded-(--radius-card)" />}

          {totals && (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
              <Kpi
                icon={<Eye className="h-3.5 w-3.5" />}
                label="Tampilan halaman"
                value={num(totals.views)}
                hint="bukan bot, bukan berkas statis"
              />
              <Kpi
                icon={<Gauge className="h-3.5 w-3.5" />}
                label="Total permintaan"
                value={num(totals.requests)}
                hint={`${num(totals.bots)} dari bot`}
              />
              <Kpi
                icon={<Users className="h-3.5 w-3.5" />}
                label="Kunjungan unik"
                value={num(totals.uniques)}
                hint="IP unik per jam, dijumlahkan"
              />
              <Kpi
                icon={<Wifi className="h-3.5 w-3.5" />}
                label="Bandwidth keluar"
                value={formatBytes(totals.bytes)}
              />
              <Kpi
                icon={<TriangleAlert className="h-3.5 w-3.5" />}
                label="Error server (5xx)"
                value={num(totals.s5xx)}
                hint={`${num(totals.s4xx)} error 4xx`}
              />
            </div>
          )}

          <p className="mt-3 text-xs text-slate-500">
            Terakhir dibaca {lastAt ? formatTime(lastAt) : 'belum pernah'} · otomatis tiap{' '}
            {Math.round(data.intervalSec / 60)} menit · disimpan {data.retentionDays} hari. Angka
            bersifat perkiraan (pengunjung unik dihitung per jam).
          </p>

          {onlyPrivateIps && (
            <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <p>
                IP yang tercatat semuanya IP jaringan lokal, artinya log mencatat IP proxy
                (NPM/Cloudflare), bukan IP pengunjung asli.
                {active?.siteId
                  ? ' Panel sudah memperbarui konfigurasi situs otomatis agar IP asli dibaca dari header X-Forwarded-For. Data lama tetap IP lokal; kunjungan baru akan tercatat dengan IP asli.'
                  : ' Situs ini adalah aplikasi (Node/Python); buat ulang konfigurasinya dari halaman aplikasi agar IP asli terbaca.'}
              </p>
              <p className="mt-2 text-xs">
                Bila kunjungan baru masih tercatat IP lokal: pastikan proxy (NPM) meneruskan header
                X-Forwarded-For (bawaan NPM sudah begitu) dan pengunjung bukan dari jaringan lokal
                Anda sendiri. Jangan tes dari dalam LAN.
              </p>
              {active?.siteId && (
                <Button
                  className="mt-2"
                  size="sm"
                  variant="ghost"
                  loading={rewrite.isPending}
                  onClick={() => rewrite.mutate(active.siteId!)}
                >
                  Perbarui konfigurasi situs
                </Button>
              )}
            </div>
          )}

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <div className="card p-4">
              <h3 className="mb-2 text-sm font-semibold text-ink">
                Tampilan dan permintaan per jam
              </h3>
              <TimeChart
                label="Grafik tampilan halaman dan permintaan"
                points={series}
                format={num}
                emptyText={empty}
                series={[
                  { key: 'requests', label: 'Permintaan', color: '#94a3b8' },
                  {
                    key: 'views',
                    label: 'Tampilan halaman',
                    color: 'var(--chart-ink)',
                    area: true,
                  },
                ]}
              />
            </div>
            <div className="card p-4">
              <h3 className="mb-2 text-sm font-semibold text-ink">Kunjungan unik per jam</h3>
              <TimeChart
                label="Grafik kunjungan unik"
                points={series}
                format={num}
                emptyText={empty}
                series={[{ key: 'uniques', label: 'IP unik', color: '#0284c7', area: true }]}
              />
            </div>
            <div className="card p-4">
              <h3 className="mb-2 text-sm font-semibold text-ink">Kode status respons</h3>
              <TimeChart
                label="Grafik kode status"
                points={series}
                format={num}
                emptyText={empty}
                series={[
                  { key: 's2xx', label: '2xx sukses', color: '#15803d' },
                  { key: 's3xx', label: '3xx alihan', color: '#0284c7' },
                  { key: 's4xx', label: '4xx error klien', color: '#f5b700' },
                  { key: 's5xx', label: '5xx error server', color: '#b91c1c' },
                ]}
              />
            </div>
            <div className="card p-4">
              <h3 className="mb-2 text-sm font-semibold text-ink">Bandwidth keluar per jam</h3>
              <TimeChart
                label="Grafik bandwidth"
                points={series}
                format={(v) => formatBytes(v)}
                emptyText={empty}
                series={[{ key: 'bytes', label: 'Data terkirim', color: '#f5b700', area: true }]}
              />
            </div>
          </div>

          {!selected && (
            <div className="mt-8">
              <SectionTitle>Ringkasan per domain</SectionTitle>
              <Table
                rows={data.domains}
                rowKey={(d) => d.domain}
                emptyMessage="Belum ada domain."
                columns={[
                  {
                    header: 'Domain',
                    render: (d) => (
                      <button
                        type="button"
                        className="font-medium text-ink hover:underline"
                        onClick={() => setSelected(d.domain)}
                      >
                        {d.domain}
                      </button>
                    ),
                  },
                  {
                    header: 'Jenis',
                    render: (d) => (
                      <Badge tone="info">{d.kind === 'app' ? 'Aplikasi' : 'Situs'}</Badge>
                    ),
                  },
                  { header: 'Tampilan', render: (d) => num(d.views) },
                  { header: 'Permintaan', render: (d) => num(d.requests) },
                  { header: 'Unik', render: (d) => num(d.uniques) },
                  { header: 'Bandwidth', render: (d) => formatBytes(d.bytes) },
                  {
                    header: '5xx',
                    render: (d) => (d.s5xx > 0 ? <Badge tone="error">{num(d.s5xx)}</Badge> : '0'),
                  },
                ]}
              />
            </div>
          )}

          {selected && active && (
            <LogPanel vmId={vmId} domain={selected} laravel={active.siteKind === 'laravel'} />
          )}

          {selected && active && (
            <div className="mt-8 grid gap-6 xl:grid-cols-3">
              <TopTable
                title="Halaman teratas"
                rows={active.topUrls}
                empty="Belum ada halaman yang dikunjungi."
              />
              <TopTable
                title="Perujuk teratas"
                rows={active.topRefs}
                empty="Belum ada kunjungan dari situs lain."
              />
              <TopTable title="IP teratas" rows={active.topIps} empty="Belum ada data IP." />
            </div>
          )}
        </>
      )}
    </div>
  );
}
