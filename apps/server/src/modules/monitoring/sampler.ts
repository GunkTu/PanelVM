import type { Ctx } from '../../context.js';
import { parseModules, type VmRow } from '../../rbac/index.js';
import { execRemote } from '../../ssh/exec.js';
import { sshTargetFor } from '../vms/service.js';
import {
  computeMetrics,
  parseSample,
  RANGES,
  SAMPLE_SCRIPT,
  type Metrics,
  type RangeKey,
  type RawSample,
} from './metrics.js';

const PRUNE_EVERY_MS = 60 * 60 * 1000;

/**
 * Pengumpul metrik berkala (agentless): tiap interval menjalankan satu skrip baca-saja di setiap VM online yang
 * modul monitoring-nya aktif, lalu menyimpan satu baris ke SQLite. Data lebih tua dari retensi (bawaan 5 hari)
 * dihapus tiap jam supaya ukuran database tetap kecil.
 */
export class MetricsSampler {
  private timer?: NodeJS.Timeout;
  private lastPrune = 0;
  private running = false;
  private readonly prev = new Map<string, RawSample>();

  constructor(
    private readonly ctx: Ctx,
    private readonly intervalMs: number,
    private readonly retentionDays: number,
  ) {}

  start(): void {
    if (this.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.sampleAll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  get retention(): number {
    return this.retentionDays;
  }
  get intervalSec(): number {
    return Math.round(this.intervalMs / 1000);
  }

  async sampleAll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const vms = (
        this.ctx.db
          .prepare(
            "SELECT * FROM vms WHERE host_key_fingerprint IS NOT NULL AND status != 'offline'",
          )
          .all() as VmRow[]
      ).filter((v) => parseModules(v.modules_enabled).monitoring);
      await Promise.all(vms.map((vm) => this.sampleOne(vm).catch(() => false)));
      if (Date.now() - this.lastPrune > PRUNE_EVERY_MS) this.prune();
    } finally {
      this.running = false;
    }
  }

  /** Ambil satu sampel dari VM. Mengembalikan true bila baris tersimpan. */
  async sampleOne(vm: VmRow, now = Date.now()): Promise<boolean> {
    const { pool } = this.ctx;
    let out: string;
    try {
      const lease = await pool.acquire(vm.id, sshTargetFor(this.ctx, vm));
      try {
        const r = await execRemote(lease.client, ['sh', '-s'], {
          stdin: SAMPLE_SCRIPT,
          timeoutMs: 10_000,
        });
        if (r.code !== 0) return false;
        out = r.stdout;
      } finally {
        lease.release();
      }
    } catch {
      pool.discardIfIdle(vm.id);
      return false;
    }
    const raw = parseSample(out);
    if (!raw) return false;
    this.store(vm.id, computeMetrics(this.prev.get(vm.id) ?? null, raw, now));
    this.prev.set(vm.id, raw);
    return true;
  }

  private store(vmId: string, m: Metrics): void {
    this.ctx.db
      .prepare(
        `INSERT OR REPLACE INTO metric_samples
         (vm_id, ts, cpu, load1, load5, load15, mem, swap, disk, net_rx, net_tx, disk_read, disk_write, iops)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        vmId,
        m.ts,
        m.cpu,
        m.load1,
        m.load5,
        m.load15,
        m.mem,
        m.swap,
        m.disk,
        m.netRx,
        m.netTx,
        m.diskRead,
        m.diskWrite,
        m.iops,
      );
  }

  prune(now = Date.now()): number {
    this.lastPrune = now;
    return this.ctx.db
      .prepare('DELETE FROM metric_samples WHERE ts < ?')
      .run(now - this.retentionDays * 24 * 3_600_000).changes;
  }

  /** Riwayat untuk grafik: rata-rata per bucket dalam rentang yang dipilih, urut waktu. */
  history(vmId: string, range: RangeKey, now = Date.now()) {
    const { windowMs, bucketMs } = RANGES[range];
    const since = now - Math.min(windowMs, this.retentionDays * 24 * 3_600_000);
    const rows = this.ctx.db
      .prepare(
        `SELECT (ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS ts,
                AVG(cpu) AS cpu, AVG(load1) AS load1, AVG(load5) AS load5, AVG(load15) AS load15,
                AVG(mem) AS mem, AVG(swap) AS swap, AVG(disk) AS disk,
                AVG(net_rx) AS netRx, AVG(net_tx) AS netTx,
                AVG(disk_read) AS diskRead, AVG(disk_write) AS diskWrite, AVG(iops) AS iops
         FROM metric_samples WHERE vm_id = ? AND ts >= ?
         GROUP BY ts / CAST(? AS INTEGER) ORDER BY ts`,
      )
      .all(bucketMs, bucketMs, vmId, since, bucketMs) as Record<string, number | null>[];
    const r1 = (v: number | null | undefined) => (v == null ? null : Math.round(v * 10) / 10);
    return rows.map((r) => ({
      ts: r.ts as number,
      cpu: r1(r.cpu),
      load1: r1(r.load1),
      load5: r1(r.load5),
      load15: r1(r.load15),
      mem: r1(r.mem),
      swap: r1(r.swap),
      disk: r1(r.disk),
      netRx: r.netRx == null ? null : Math.round(r.netRx),
      netTx: r.netTx == null ? null : Math.round(r.netTx),
      diskRead: r.diskRead == null ? null : Math.round(r.diskRead),
      diskWrite: r.diskWrite == null ? null : Math.round(r.diskWrite),
      iops: r1(r.iops),
    }));
  }
}
