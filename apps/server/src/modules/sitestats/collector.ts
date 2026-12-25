import type { Ctx } from '../../context.js';
import { parseModules, type VmRow } from '../../rbac/index.js';
import { execRemote } from '../../ssh/exec.js';
import { sshTargetFor } from '../vms/service.js';
import { aggregate, HOUR_MS, parseChunks, statsScript, topN } from './parse.js';

const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface DomainRef {
  domain: string;
  webServer: 'nginx' | 'apache';
}

/** Lokasi access log yang ditulis konfigurasi situs panel (Nginx: /var/log/nginx, Apache: /var/log/apache2). */
export const accessLogPath = (d: DomainRef): string => logPath(d, 'access');

/** Log error web server untuk satu domain (berdampingan dengan access log). */
export const logPath = (d: DomainRef, type: 'access' | 'error'): string =>
  `/var/log/${d.webServer === 'apache' ? 'apache2' : 'nginx'}/${d.domain}.${type}.log`;

/** Semua domain milik VM yang dikelola panel: situs web dan aplikasi (Node/Python, selalu Nginx). */
export function domainsOf(
  ctx: Ctx,
  vmId: string,
): (DomainRef & { kind: 'site' | 'app'; siteId: string | null })[] {
  const sites = ctx.db
    .prepare(
      'SELECT id, domain, web_server AS webServer FROM sites WHERE vm_id = ? ORDER BY domain',
    )
    .all(vmId) as { id: string; domain: string; webServer: 'nginx' | 'apache' }[];
  const apps = ctx.db
    .prepare(
      "SELECT domain FROM vm_tasks WHERE vm_id = ? AND kind = 'app' AND domain IS NOT NULL ORDER BY domain",
    )
    .all(vmId) as { domain: string }[];
  return [
    ...sites.map((s) => ({
      domain: s.domain,
      webServer: s.webServer,
      kind: 'site' as const,
      siteId: s.id,
    })),
    ...apps.map((a) => ({
      domain: a.domain,
      webServer: 'nginx' as const,
      kind: 'app' as const,
      siteId: null,
    })),
  ];
}

/**
 * Pengumpul statistik web (agentless): tiap interval membaca baris BARU access log semua domain satu VM dengan
 * satu perintah SSH, mengagregatnya per jam, dan menyimpan hasilnya. Data lebih tua dari retensi dibuang.
 */
export class SiteStatsCollector {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastPrune = 0;
  /** IP unik yang sudah dihitung pada jam berjalan, agar pengambilan berulang tidak menghitung dua kali. */
  private readonly seen = new Map<string, Set<string>>();

  constructor(
    private readonly ctx: Ctx,
    private readonly intervalMs: number,
    private readonly retentionDays: number,
  ) {}

  start(): void {
    if (this.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.collectAll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  get intervalSec(): number {
    return Math.round(this.intervalMs / 1000);
  }
  get retention(): number {
    return this.retentionDays;
  }

  async collectAll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const vms = (
        this.ctx.db
          .prepare(
            "SELECT * FROM vms WHERE host_key_fingerprint IS NOT NULL AND status != 'offline'",
          )
          .all() as VmRow[]
      ).filter((v) => parseModules(v.modules_enabled).sites);
      for (const vm of vms) await this.collectVm(vm).catch(() => 0);
      if (Date.now() - this.lastPrune > PRUNE_EVERY_MS) this.prune();
    } finally {
      this.running = false;
    }
  }

  /** Ambil dan simpan data baru satu VM. Mengembalikan jumlah baris log yang diproses. */
  async collectVm(vm: VmRow, now = Date.now()): Promise<number> {
    const { db, pool } = this.ctx;
    const domains = domainsOf(this.ctx, vm.id);
    if (domains.length === 0) return 0;
    const offsets = new Map(
      (
        db
          .prepare('SELECT domain, byte_offset AS off FROM site_log_offsets WHERE vm_id = ?')
          .all(vm.id) as { domain: string; off: number }[]
      ).map((r) => [r.domain, r.off]),
    );
    const stdin =
      domains
        .map((d) => `${d.domain} ${accessLogPath(d)} ${offsets.get(d.domain) ?? -1}`)
        .join('\n') + '\n';

    let out: string;
    try {
      const lease = await pool.acquire(vm.id, sshTargetFor(this.ctx, vm));
      try {
        const r = await execRemote(lease.client, ['sh', '-s'], {
          stdin: statsScript(stdin),
          timeoutMs: 60_000,
          sudo: vm.ssh_user !== 'root',
        });
        if (r.code !== 0) return 0;
        out = r.stdout;
      } finally {
        lease.release();
      }
    } catch {
      pool.discardIfIdle(vm.id);
      return 0;
    }

    const minHour = Math.floor((now - this.retentionDays * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    let processed = 0;
    for (const chunk of parseChunks(out)) {
      if (!domains.some((d) => d.domain === chunk.key)) continue; // hanya domain yang kita minta
      const aggs = aggregate(chunk.lines, chunk.key, minHour);
      processed += chunk.lines.length;
      db.transaction(() => {
        for (const [hour, a] of aggs) {
          const seenKey = `${vm.id}|${chunk.key}|${hour}`;
          let seen = this.seen.get(seenKey);
          if (!seen) this.seen.set(seenKey, (seen = new Set()));
          let fresh = 0;
          for (const ip of a.ips)
            if (!seen.has(ip)) {
              seen.add(ip);
              fresh += 1;
            }
          db.prepare(
            `INSERT INTO site_stats_hourly (vm_id, domain, hour, requests, views, bots, bytes, s2xx, s3xx, s4xx, s5xx, uniques)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(vm_id, domain, hour) DO UPDATE SET
               requests = requests + excluded.requests, views = views + excluded.views, bots = bots + excluded.bots,
               bytes = bytes + excluded.bytes, s2xx = s2xx + excluded.s2xx, s3xx = s3xx + excluded.s3xx,
               s4xx = s4xx + excluded.s4xx, s5xx = s5xx + excluded.s5xx, uniques = uniques + excluded.uniques`,
          ).run(
            vm.id,
            chunk.key,
            hour,
            a.requests,
            a.views,
            a.bots,
            a.bytes,
            a.s2,
            a.s3,
            a.s4,
            a.s5,
            fresh,
          );
          const top = db.prepare(
            `INSERT INTO site_stats_top (vm_id, domain, hour, kind, key, hits) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(vm_id, domain, hour, kind, key) DO UPDATE SET hits = hits + excluded.hits`,
          );
          for (const [k, n] of topN(a.urls)) top.run(vm.id, chunk.key, hour, 'url', k, n);
          for (const [k, n] of topN(a.refs)) top.run(vm.id, chunk.key, hour, 'ref', k, n);
          for (const [k, n] of topN(a.ipHits)) top.run(vm.id, chunk.key, hour, 'ip', k, n);
        }
        db.prepare(
          `INSERT INTO site_log_offsets (vm_id, domain, byte_offset, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(vm_id, domain) DO UPDATE SET byte_offset = excluded.byte_offset, updated_at = excluded.updated_at`,
        ).run(vm.id, chunk.key, chunk.newOffset, now);
      })();
    }
    // Buang himpunan IP untuk jam yang sudah lewat lebih dari 2 jam.
    for (const k of this.seen.keys()) {
      const hour = Number(k.split('|')[2]);
      if (hour < Math.floor(now / HOUR_MS) * HOUR_MS - 2 * HOUR_MS) this.seen.delete(k);
    }
    return processed;
  }

  prune(now = Date.now()): number {
    this.lastPrune = now;
    const cutoff = Math.floor((now - this.retentionDays * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const { db } = this.ctx;
    return (
      db.prepare('DELETE FROM site_stats_hourly WHERE hour < ?').run(cutoff).changes +
      db.prepare('DELETE FROM site_stats_top WHERE hour < ?').run(cutoff).changes
    );
  }
}
