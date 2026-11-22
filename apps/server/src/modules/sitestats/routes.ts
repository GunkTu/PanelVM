import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { notFound } from '../../errors.js';
import { assertVmAccess } from '../../rbac/index.js';
import { execRemote } from '../../ssh/exec.js';
import { privOpts, withVm } from '../vms/service.js';
import { rateLimit } from '../../ratelimit.js';
import { domainsOf, logPath } from './collector.js';
import { HOUR_MS } from './parse.js';

const RANGES = { '6h': 6, '24h': 24, '5d': 120 } as const;
type RangeKey = keyof typeof RANGES;
const vmParams = z.object({ vmId: z.string().uuid() });
const rangeQuery = z.object({
  range: z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]).default('24h'),
});

interface HourRow {
  hour: number;
  requests: number;
  views: number;
  bots: number;
  bytes: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  uniques: number;
}

export function siteStatsRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db } = ctx;

  /** Rentang jam: dari jam sekarang mundur sejumlah jam (dibatasi retensi), termasuk jam yang sedang berjalan. */
  const windowFor = (range: RangeKey, now = Date.now()) => {
    const hours = Math.min(RANGES[range], ctx.statsCollector.retention * 24);
    const end = Math.floor(now / HOUR_MS) * HOUR_MS;
    return { start: end - (hours - 1) * HOUR_MS, end, hours };
  };

  /** Isi jam tanpa data dengan nol agar grafik kontinu. */
  const fill = (rows: HourRow[], start: number, hours: number) => {
    const by = new Map(rows.map((r) => [r.hour, r]));
    return Array.from({ length: hours }, (_, i) => {
      const hour = start + i * HOUR_MS;
      return (
        by.get(hour) ?? {
          hour,
          requests: 0,
          views: 0,
          bots: 0,
          bytes: 0,
          s2xx: 0,
          s3xx: 0,
          s4xx: 0,
          s5xx: 0,
          uniques: 0,
        }
      );
    }).map((r) => ({ ts: r.hour, ...r }));
  };

  const sum = (rows: HourRow[]) => ({
    views: rows.reduce((s, r) => s + r.views, 0),
    requests: rows.reduce((s, r) => s + r.requests, 0),
    bots: rows.reduce((s, r) => s + r.bots, 0),
    uniques: rows.reduce((s, r) => s + r.uniques, 0),
    bytes: rows.reduce((s, r) => s + r.bytes, 0),
    s2xx: rows.reduce((s, r) => s + r.s2xx, 0),
    s3xx: rows.reduce((s, r) => s + r.s3xx, 0),
    s4xx: rows.reduce((s, r) => s + r.s4xx, 0),
    s5xx: rows.reduce((s, r) => s + r.s5xx, 0),
  });

  const hourly = (vmId: string, domain: string | null, start: number) =>
    (domain
      ? db
          .prepare(
            'SELECT hour, requests, views, bots, bytes, s2xx, s3xx, s4xx, s5xx, uniques FROM site_stats_hourly WHERE vm_id = ? AND domain = ? AND hour >= ? ORDER BY hour',
          )
          .all(vmId, domain, start)
      : db
          .prepare(
            `SELECT hour, SUM(requests) requests, SUM(views) views, SUM(bots) bots, SUM(bytes) bytes,
                    SUM(s2xx) s2xx, SUM(s3xx) s3xx, SUM(s4xx) s4xx, SUM(s5xx) s5xx, SUM(uniques) uniques
             FROM site_stats_hourly WHERE vm_id = ? AND hour >= ? GROUP BY hour ORDER BY hour`,
          )
          .all(vmId, start)) as HourRow[];

  /** Ringkasan semua domain di VM + deret jam gabungan. */
  app.get(
    '/api/vms/:vmId/webstats',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vmId } = vmParams.parse(req.params);
      const vm = assertVmAccess(db, actor(req), vmId, 'sites');
      const { range } = rangeQuery.parse(req.query);
      const w = windowFor(range);
      const updated = new Map(
        (
          db
            .prepare('SELECT domain, updated_at AS at FROM site_log_offsets WHERE vm_id = ?')
            .all(vm.id) as { domain: string; at: number }[]
        ).map((r) => [r.domain, r.at]),
      );
      const domains = domainsOf(ctx, vm.id).map((d) => {
        const rows = hourly(vm.id, d.domain, w.start);
        const t = sum(rows);
        return {
          domain: d.domain,
          kind: d.kind,
          siteId: d.siteId,
          ...t,
          errors: t.s5xx,
          lastCollectedAt: updated.get(d.domain) ?? null,
        };
      });
      return {
        range,
        intervalSec: ctx.statsCollector.intervalSec,
        retentionDays: ctx.statsCollector.retention,
        domains,
        series: fill(hourly(vm.id, null, w.start), w.start, w.hours),
      };
    },
  );

  /** Rincian satu domain: deret jam, total, kode status, halaman/perujuk/IP teratas. */
  app.get(
    '/api/vms/:vmId/webstats/domain',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vmId } = vmParams.parse(req.params);
      const vm = assertVmAccess(db, actor(req), vmId, 'sites');
      const { range } = rangeQuery.parse(req.query);
      const { domain } = z.object({ domain: z.string().min(3).max(253) }).parse(req.query);
      const info = domainsOf(ctx, vm.id).find((d) => d.domain === domain);
      if (!info) throw notFound('Domain');
      const w = windowFor(range);
      const rows = hourly(vm.id, domain, w.start);
      const top = (kind: 'url' | 'ref' | 'ip') =>
        db
          .prepare(
            `SELECT key, SUM(hits) AS hits FROM site_stats_top
             WHERE vm_id = ? AND domain = ? AND kind = ? AND hour >= ?
             GROUP BY key ORDER BY hits DESC LIMIT 10`,
          )
          .all(vm.id, domain, kind, w.start) as { key: string; hits: number }[];
      const at = db
        .prepare('SELECT updated_at AS at FROM site_log_offsets WHERE vm_id = ? AND domain = ?')
        .get(vm.id, domain) as { at: number } | undefined;
      const siteKind = info.siteId
        ? ((
            db.prepare('SELECT kind FROM sites WHERE id = ?').get(info.siteId) as
              { kind: string } | undefined
          )?.kind ?? null)
        : null;
      return {
        range,
        domain,
        kind: info.kind,
        siteKind,
        siteId: info.siteId,
        webServer: info.webServer,
        intervalSec: ctx.statsCollector.intervalSec,
        retentionDays: ctx.statsCollector.retention,
        lastCollectedAt: at?.at ?? null,
        totals: sum(rows),
        series: fill(rows, w.start, w.hours),
        topUrls: top('url'),
        topRefs: top('ref'),
        topIps: top('ip'),
      };
    },
  );

  /** Ambil log baru sekarang (tanpa menunggu interval). */
  app.post(
    '/api/vms/:vmId/webstats/refresh',
    { config: rateLimit(6), onRequest: requireActive },
    async (req) => {
      const { vmId } = vmParams.parse(req.params);
      const vm = assertVmAccess(db, actor(req), vmId, 'sites');
      const processed = await ctx.statsCollector.collectVm(vm);
      return { ok: true, processed };
    },
  );

  /**
   * Log respons situs (akses, error web server, atau laravel.log): N baris terakhir, dengan penyaring teks biasa
   * opsional. Domain harus milik VM ini; jalur dibuat panel dari domain tervalidasi dan penyaring dikirim sebagai
   * argumen (bukan disambung ke perintah shell).
   */
  app.get(
    '/api/vms/:vmId/webstats/logs',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vmId } = vmParams.parse(req.params);
      const vm = assertVmAccess(db, actor(req), vmId, 'sites');
      const q = z
        .object({
          domain: z.string().min(3).max(253),
          type: z.enum(['access', 'error', 'laravel']).default('access'),
          lines: z.coerce.number().int().min(20).max(500).default(200),
          filter: z.string().max(100).default(''),
        })
        .parse(req.query);
      const info = domainsOf(ctx, vm.id).find((d) => d.domain === q.domain);
      if (!info) throw notFound('Domain');
      let path: string;
      if (q.type === 'laravel') {
        const site = db
          .prepare("SELECT root_path FROM sites WHERE id = ? AND kind = 'laravel'")
          .get(info.siteId ?? '') as { root_path: string } | undefined;
        if (!site) throw notFound('Log Laravel');
        path = `${site.root_path}/storage/logs/laravel.log`;
      } else {
        path = logPath(info, q.type);
      }
      const r = await withVm(ctx, vm, (lease) =>
        execRemote(
          lease.client,
          [
            'sh',
            '-c',
            'if [ ! -f "$1" ]; then echo "__NOFILE__"; exit 0; fi; if [ -n "$2" ]; then tail -n 5000 "$1" | grep -F -- "$2" | tail -n "$3"; else tail -n "$3" "$1"; fi',
            'sh',
            path,
            q.filter,
            String(q.lines),
          ],
          { ...privOpts(vm), timeoutMs: 20_000, maxBytes: 512 * 1024 },
        ),
      );
      const missing = r.stdout.trim() === '__NOFILE__';
      return {
        domain: q.domain,
        type: q.type,
        path,
        missing,
        truncated: r.truncated,
        log: missing ? '' : r.stdout.slice(-256 * 1024),
      };
    },
  );
}
