/**
 * Metrik deret waktu VM: satu skrip shell STATIS (hanya membaca /proc dan df, tanpa tidur) yang dijalankan
 * sampler tiap menit. Laju (CPU, jaringan, disk) dihitung dari selisih dua sampel berurutan di sisi panel.
 */
export const SAMPLE_SCRIPT = `echo "t=$(date +%s)"
echo "load=$(cut -d' ' -f1-3 /proc/loadavg)"
echo "##stat"
head -n1 /proc/stat
echo "##mem"
grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo
echo "##net"
cat /proc/net/dev
echo "##dio"
cat /proc/diskstats 2>/dev/null
echo "##disk"
df -P -B1 / 2>/dev/null
`;

export interface RawSample {
  /** Detik epoch menurut jam VM. */
  t: number;
  load: [number, number, number];
  cpu: number[];
  memTotal: number;
  memUsed: number;
  swapTotal: number;
  swapUsed: number;
  netRx: number;
  netTx: number;
  diskRead: number;
  diskWrite: number;
  diskIos: number;
  diskPercent: number | null;
}

export interface Metrics {
  ts: number;
  cpu: number | null;
  load1: number;
  load5: number;
  load15: number;
  mem: number | null;
  swap: number | null;
  disk: number | null;
  netRx: number | null;
  netTx: number | null;
  diskRead: number | null;
  diskWrite: number | null;
  iops: number | null;
}

const num = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function splitSections(text: string): {
  kv: Record<string, string>;
  sec: Record<string, string[]>;
} {
  const kv: Record<string, string> = {};
  const sec: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const s = /^##(\w+)$/.exec(line);
    if (s) {
      current = s[1]!;
      sec[current] = [];
      continue;
    }
    if (current) {
      if (line.trim()) sec[current]!.push(line);
      continue;
    }
    const m = /^(\w+)=(.*)$/.exec(line);
    if (m) kv[m[1]!] = m[2]!.trim();
  }
  return { kv, sec };
}

/** Antarmuka jaringan yang dihitung: bukan loopback dan bukan antarmuka virtual kontainer/bridge. */
const VIRTUAL_IF = /^(lo|veth|docker|br-|virbr|cni|flannel|cali)/;
/** Disk utuh saja (partisi dikecualikan agar tidak terhitung dua kali). */
const WHOLE_DISK = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

export function netTotals(lines: string[]): {
  rx: number;
  tx: number;
  ifaces: { name: string; rx: number; tx: number }[];
} {
  const ifaces: { name: string; rx: number; tx: number }[] = [];
  for (const l of lines) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(l);
    if (!m) continue;
    const f = m[2]!.trim().split(/\s+/).map(num);
    if (f.length < 9) continue;
    ifaces.push({ name: m[1]!, rx: f[0]!, tx: f[8]! });
  }
  const real = ifaces.filter((i) => !VIRTUAL_IF.test(i.name));
  return {
    rx: real.reduce((s, i) => s + i.rx, 0),
    tx: real.reduce((s, i) => s + i.tx, 0),
    ifaces: real,
  };
}

export function diskTotals(lines: string[]): { read: number; write: number; ios: number } {
  let read = 0;
  let write = 0;
  let ios = 0;
  for (const l of lines) {
    const f = l.trim().split(/\s+/);
    if (f.length < 14 || !WHOLE_DISK.test(f[2]!)) continue;
    ios += num(f[3]) + num(f[7]);
    read += num(f[5]) * 512;
    write += num(f[9]) * 512;
  }
  return { read, write, ios };
}

export function parseSample(text: string): RawSample | null {
  const { kv, sec } = splitSections(text);
  const t = num(kv.t);
  const cpuLine = sec.stat?.[0];
  if (!t || !cpuLine) return null;
  const meminfo: Record<string, number> = {};
  for (const l of sec.mem ?? []) {
    const m = /^(\w+):\s+(\d+)/.exec(l);
    if (m) meminfo[m[1]!] = Number(m[2]) * 1024;
  }
  const memTotal = meminfo.MemTotal ?? 0;
  const available =
    meminfo.MemAvailable ?? (meminfo.MemFree ?? 0) + (meminfo.Buffers ?? 0) + (meminfo.Cached ?? 0);
  const swapTotal = meminfo.SwapTotal ?? 0;
  const net = netTotals(sec.net ?? []);
  const dio = diskTotals(sec.dio ?? []);
  const df = (sec.disk ?? []).slice(1)[0]?.trim().split(/\s+/);
  const diskTotal = num(df?.[1]);
  const load = (kv.load ?? '').split(' ').map(num);
  return {
    t,
    load: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    cpu: cpuLine.trim().split(/\s+/).slice(1, 9).map(Number),
    memTotal,
    memUsed: Math.max(0, memTotal - available),
    swapTotal,
    swapUsed: Math.max(0, swapTotal - (meminfo.SwapFree ?? 0)),
    netRx: net.rx,
    netTx: net.tx,
    diskRead: dio.read,
    diskWrite: dio.write,
    diskIos: dio.ios,
    diskPercent: diskTotal > 0 ? Math.round((num(df?.[2]) / diskTotal) * 1000) / 10 : null,
  };
}

const pct = (used: number, total: number): number | null =>
  total > 0 ? Math.round((used / total) * 1000) / 10 : null;

/**
 * Hitung metrik dari sampel sekarang dan sebelumnya. Laju bernilai null bila tidak ada sampel sebelumnya,
 * selang waktu tidak masuk akal (jam VM mundur, VM baru restart sehingga penghitung mereset), atau tidak ada data.
 */
export function computeMetrics(prev: RawSample | null, cur: RawSample, tsMs: number): Metrics {
  const dt = prev ? cur.t - prev.t : 0;
  const ok = !!prev && dt > 0 && dt < 3600;
  const rate = (a: number, b: number): number | null => {
    if (!ok) return null;
    const d = a - b;
    return d >= 0 ? Math.round(d / dt) : null;
  };
  let cpu: number | null = null;
  if (ok && prev) {
    const total = (v: number[]) => v.reduce((s, n) => s + n, 0);
    const idle = (v: number[]) => (v[3] ?? 0) + (v[4] ?? 0);
    const dTotal = total(cur.cpu) - total(prev.cpu);
    if (dTotal > 0)
      cpu = Math.max(
        0,
        Math.min(100, Math.round((1 - (idle(cur.cpu) - idle(prev.cpu)) / dTotal) * 1000) / 10),
      );
  }
  return {
    ts: tsMs,
    cpu,
    load1: cur.load[0],
    load5: cur.load[1],
    load15: cur.load[2],
    mem: pct(cur.memUsed, cur.memTotal),
    swap: pct(cur.swapUsed, cur.swapTotal),
    disk: cur.diskPercent,
    netRx: prev ? rate(cur.netRx, prev.netRx) : null,
    netTx: prev ? rate(cur.netTx, prev.netTx) : null,
    diskRead: prev ? rate(cur.diskRead, prev.diskRead) : null,
    diskWrite: prev ? rate(cur.diskWrite, prev.diskWrite) : null,
    iops: prev ? rate(cur.diskIos, prev.diskIos) : null,
  };
}

/** Pilihan rentang waktu: lama jendela dan ukuran bucket rata-rata (agar grafik maksimal ~500 titik). */
export const RANGES = {
  '1h': { windowMs: 3_600_000, bucketMs: 60_000 },
  '6h': { windowMs: 6 * 3_600_000, bucketMs: 2 * 60_000 },
  '24h': { windowMs: 24 * 3_600_000, bucketMs: 5 * 60_000 },
  '5d': { windowMs: 5 * 24 * 3_600_000, bucketMs: 15 * 60_000 },
} as const;
export type RangeKey = keyof typeof RANGES;
