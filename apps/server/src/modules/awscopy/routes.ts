import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createGzip } from 'node:zlib';
import { z } from 'zod';
import { actor, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, forbidden } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess, type VmRow } from '../../rbac/index.js';
import { HostKeyError, scanHostKey } from '../../ssh/connect.js';
import { toPublicJob } from '../jobs/service.js';
import { MysqlDriver } from '../databases/mysql.js';
import { DOMAIN_RE } from '../sites/nginx.js';
import { privOpts, sshTargetFor, withVm } from '../vms/service.js';
import { runCopy, type CopyStep } from './copy.js';
import {
  DB_NAME_RE,
  hasWorkersFor,
  inspectSource,
  loadSource,
  siteNameOf,
  type CopyKind,
} from './plan.js';
import { activeDomainsOf, awsSiteInfo, runAws } from './remote.js';
import {
  awsConnError,
  encryptedKeyPair,
  HOST_RE,
  loadTarget,
  notConfigured,
  openAws,
  toPublicTarget,
  USER_RE,
} from './target.js';

const vmParams = z.object({ vmId: z.string().uuid() });
const kind = z.enum(['site', 'app']);
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DOMAIN_RE, 'Domain tidak valid. Contoh: www.contoh.com (huruf kecil, tanpa http://).');
const dbName = z
  .string()
  .regex(DB_NAME_RE, 'Nama database hanya boleh huruf, angka, garis bawah, $ dan tanda hubung.');

const targetBody = z.object({
  host: z
    .string()
    .trim()
    .regex(
      HOST_RE,
      'Alamat tidak valid. Isi IP Tailscale server AWS (mis. 100.x.y.z) atau nama host.',
    ),
  port: z.number().int().min(1).max(65535).default(22),
  username: z
    .string()
    .trim()
    .regex(USER_RE, 'Nama user SSH tidak valid. Contoh: ubuntu.')
    .default('ubuntu'),
});

const planQuery = z.object({ kind, id: z.string().uuid() });

const startBody = z.object({
  kind,
  id: z.string().uuid(),
  database: z
    .object({ mode: z.enum(['auto', 'name', 'none', 'manual']), name: dbName.optional() })
    .default({ mode: 'auto' }),
  extraDomains: z.array(domain).max(5).default([]),
  workers: z.boolean().optional(),
  /** Timpa data situs yang sedang aktif di AWS. Khusus admin; tanpa ini situs aktif ditolak. */
  overwrite: z.boolean().optional(),
  dbUser: z
    .string()
    .regex(
      /^[A-Za-z0-9_.-]{1,32}$/,
      'User database hanya boleh huruf, angka, titik, garis bawah, atau tanda hubung.',
    )
    .optional(),
  dbPassword: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\r\n\0]+$/, 'Password database tidak boleh berisi baris baru.')
    .optional(),
});

interface CopyRow {
  id: string;
  site_id: string | null;
  task_id: string | null;
  db_choice: string | null;
  last_at: number | null;
  last_ok: number | null;
  last_failed_step: CopyStep | null;
  last_summary: string | null;
}

const parseJson = <T>(raw: string | null): T | null => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

const publicState = (r: CopyRow) => ({
  kind: (r.site_id ? 'site' : 'app') as CopyKind,
  id: (r.site_id ?? r.task_id)!,
  dbChoice: parseJson<{ mode: string; name?: string }>(r.db_choice),
  lastAt: r.last_at,
  lastOk: r.last_ok === null ? null : r.last_ok === 1,
  failedStep: r.last_failed_step,
  summary: parseJson<Record<string, unknown>>(r.last_summary),
});

/**
 * Salin situs ke server cadangan AWS. SEMUA endpoint khusus admin (dicek di server lewat requireAdmin).
 * Terhadap CT hanya ada operasi baca; kunci SSH AWS terenkripsi dan tidak pernah dikirim ke browser.
 */
export function awsCopyRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const rec = (
    req: FastifyRequest,
    action: string,
    target: string,
    result: 'ok' | 'fail' = 'ok',
    meta?: Record<string, unknown>,
    vmId?: string,
  ) =>
    audit.record({
      userId: actor(req).id,
      vmId: vmId ?? null,
      ip: req.ip,
      action: `awscopy.${action}`,
      target,
      result,
      meta,
    });

  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(db, user, vmId, 'sites'), userId: user.id };
  };

  // ---------- Pengaturan koneksi AWS ----------

  app.get('/api/admin/aws', { onRequest: requireAdmin }, async () =>
    toPublicTarget(loadTarget(db)),
  );

  app.put('/api/admin/aws', { config: rateLimit(10), onRequest: requireAdmin }, async (req) => {
    const b = targetBody.parse(req.body);
    const row = loadTarget(db);
    if (!row) {
      const keys = encryptedKeyPair(ctx);
      db.prepare(
        'INSERT INTO aws_target (id, host, port, username, ssh_private_key_enc, ssh_public_key, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
      ).run(b.host, b.port, b.username, keys.enc, keys.publicKey, Date.now());
    } else {
      // Alamat/port berubah = server lain: persetujuan host key harus diulang.
      const moved = row.host !== b.host || row.port !== b.port;
      db.prepare(
        `UPDATE aws_target SET host = ?, port = ?, username = ?${moved ? ', host_key_fingerprint = NULL' : ''} WHERE id = 1`,
      ).run(b.host, b.port, b.username);
    }
    rec(req, 'config', b.host, 'ok', { port: b.port, username: b.username });
    return toPublicTarget(loadTarget(db));
  });

  app.delete('/api/admin/aws', { config: rateLimit(10), onRequest: requireAdmin }, async (req) => {
    db.prepare('DELETE FROM aws_target WHERE id = 1').run();
    rec(req, 'delete', 'aws');
    return { ok: true };
  });

  app.post(
    '/api/admin/aws/regenerate-key',
    { config: rateLimit(5), onRequest: requireAdmin },
    async (req) => {
      const row = loadTarget(db);
      if (!row) throw notConfigured();
      const keys = encryptedKeyPair(ctx);
      db.prepare(
        'UPDATE aws_target SET ssh_private_key_enc = ?, ssh_public_key = ? WHERE id = 1',
      ).run(keys.enc, keys.publicKey);
      rec(req, 'regenerate_key', row.host);
      return toPublicTarget(loadTarget(db));
    },
  );

  app.post('/api/admin/aws/scan', { config: rateLimit(10), onRequest: requireAdmin }, async () => {
    const row = loadTarget(db);
    if (!row) throw notConfigured();
    try {
      const fingerprint = await scanHostKey(row.host, row.port);
      return { fingerprint, approved: fingerprint === row.host_key_fingerprint };
    } catch (e) {
      throw awsConnError(e, row.host, row.username);
    }
  });

  app.post(
    '/api/admin/aws/approve',
    { config: rateLimit(10), onRequest: requireAdmin },
    async (req) => {
      const { fingerprint } = z
        .object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) })
        .parse(req.body);
      const row = loadTarget(db);
      if (!row) throw notConfigured();
      // Pindai ulang: yang disetujui harus persis yang sedang disajikan server (bukan sekadar kiriman browser).
      let current: string;
      try {
        current = await scanHostKey(row.host, row.port);
      } catch (e) {
        throw awsConnError(e, row.host, row.username);
      }
      if (current !== fingerprint)
        throw new AppError(
          409,
          'aws_fingerprint_mismatch',
          'Fingerprint yang Anda setujui berbeda dengan yang sekarang disajikan server AWS. Pindai ulang, cocokkan dengan fingerprint di server AWS, lalu setujui lagi.',
        );
      db.prepare('UPDATE aws_target SET host_key_fingerprint = ? WHERE id = 1').run(current);
      rec(req, 'approve_hostkey', row.host, 'ok', { fingerprint: current });
      return toPublicTarget(loadTarget(db));
    },
  );

  app.post(
    '/api/admin/aws/test',
    { config: rateLimit(10), onRequest: requireAdmin },
    async (req) => {
      try {
        const client = await openAws(ctx);
        try {
          const s = await runAws(client, 'status');
          db.prepare('UPDATE aws_target SET last_ok_at = ? WHERE id = 1').run(Date.now());
          rec(req, 'test', 'aws');
          return {
            ok: true,
            status: {
              activeDomains: activeDomainsOf(s),
              diskFree: typeof s.disk_free === 'number' ? s.disk_free : null,
              phpVersions: Array.isArray(s.php_versions) ? s.php_versions.map(String) : [],
              dbEngine: typeof s.db_engine === 'string' ? s.db_engine : null,
              sites: Array.isArray(s.sites) ? s.sites.length : 0,
            },
          };
        } finally {
          client.end();
        }
      } catch (e) {
        rec(req, 'test', 'aws', 'fail');
        throw e;
      }
    },
  );

  // ---------- Per situs ----------

  /** Status salinan terakhir semua situs/aplikasi di VM ini (untuk ditampilkan di daftar Website). */
  app.get('/api/vms/:vmId/aws-copy', { onRequest: requireAdmin }, async (req) => {
    const { vm } = access(req);
    const rows = db.prepare('SELECT * FROM aws_copies WHERE vm_id = ?').all(vm.id) as CopyRow[];
    const t = loadTarget(db);
    return {
      configured: !!t,
      approved: !!t?.host_key_fingerprint,
      items: rows.map(publicState),
    };
  });

  /** Hasil bacaan situs untuk dialog konfirmasi. HANYA membaca CT. Isi .env dan password tidak pernah dikembalikan. */
  app.get(
    '/api/vms/:vmId/aws-copy/plan',
    { config: rateLimit(20), onRequest: requireAdmin },
    async (req) => {
      const { vm } = access(req);
      const q = planQuery.parse(req.query);
      const src = loadSource(ctx, vm, q.kind, q.id);
      const workers = hasWorkersFor(ctx, vm, src);
      const insp = await withVm(ctx, vm, (lease) =>
        inspectSource(vm, lease, src, { hasWorkers: workers }),
      );
      const col = q.kind === 'site' ? 'site_id' : 'task_id';
      const prev = db.prepare(`SELECT * FROM aws_copies WHERE ${col} = ?`).get(src.id) as
        CopyRow | undefined;
      const t = loadTarget(db);
      // Keadaan situs ini di AWS (hanya baca; `status`). Gagal menjangkau AWS tidak menggagalkan dialog.
      const awsInfo = {
        configured: !!t,
        approved: !!t?.host_key_fingerprint,
        reachable: false,
        siteExists: false,
        siteActive: false,
        activeDomains: [] as string[],
        error: null as string | null,
      };
      if (t?.host_key_fingerprint) {
        try {
          const client = await openAws(ctx);
          try {
            const st = await runAws(client, 'status', { timeoutMs: 20_000 });
            const site = awsSiteInfo(st, siteNameOf(src.domain));
            awsInfo.reachable = true;
            awsInfo.siteExists = site.exists;
            awsInfo.siteActive = site.active;
            awsInfo.activeDomains = activeDomainsOf(st);
          } finally {
            client.end();
          }
        } catch (e) {
          awsInfo.error = e instanceof AppError ? e.message : 'Server AWS tidak bisa dijangkau.';
        }
      }
      return {
        source: {
          kind: src.kind,
          id: src.id,
          title: src.title,
          domain: src.domain,
          type: src.type,
          php: src.php,
          docroot: src.docroot,
          start: src.start,
          webServer: src.webServer,
          rootPath: src.rootPath,
        },
        awsName: siteNameOf(src.domain),
        envPresent: insp.envPresent,
        envDb: insp.envDb,
        dbEngine: insp.dbEngine,
        databases: insp.databases,
        fileBytes: insp.fileBytes,
        warnings: insp.warnings,
        suggestion: { workers, database: { mode: 'auto' as const } },
        previous: prev ? publicState(prev) : null,
        aws: awsInfo,
      };
    },
  );

  /** Mulai salinan (job latar belakang, satu per VM). Dua klik beruntun menghasilkan 409, bukan dua job. */
  app.post(
    '/api/vms/:vmId/aws-copy',
    { config: rateLimit(5), onRequest: requireAdmin },
    async (req, reply) => {
      const { vm, userId } = access(req);
      const b = startBody.parse(req.body);
      const src = loadSource(ctx, vm, b.kind, b.id);
      const t = loadTarget(db);
      if (!t) throw notConfigured();
      if (!t.host_key_fingerprint)
        throw awsConnError(new HostKeyError('', null), t.host, t.username);
      // Menimpa data situs yang sedang aktif hanya boleh oleh admin. requireAdmin sudah menolak yang lain; cek ini
      // sengaja diulang di sini agar aturannya tetap berlaku bila guard rute berubah.
      if (b.overwrite && actor(req).role !== 'admin')
        throw forbidden('Hanya admin yang boleh menimpa data situs yang sedang aktif di AWS.');
      if (b.extraDomains.includes(src.domain))
        throw new AppError(
          400,
          'aws_domain_dup',
          'Domain tambahan tidak boleh sama dengan domain situs. Hapus yang dobel, lalu coba lagi.',
        );
      if (b.database.mode === 'name' && !b.database.name)
        throw new AppError(400, 'aws_db_name', 'Pilih database yang akan disalin.');
      if (b.dbUser && !b.dbPassword)
        throw new AppError(400, 'aws_db_cred', 'Isi password database untuk user yang diberikan.');

      const job = ctx.jobs.start(
        {
          vmId: vm.id,
          userId,
          ip: req.ip,
          kind: 'aws_copy',
          title: `Salin ke AWS: ${src.title}`,
          vmName: vm.name,
        },
        (log) =>
          runCopy(
            ctx,
            vm,
            {
              src,
              db: { mode: b.database.mode, ...(b.database.name ? { name: b.database.name } : {}) },
              extraDomains: b.extraDomains,
              ...(b.workers !== undefined ? { workers: b.workers } : {}),
              ...(b.overwrite ? { overwrite: true } : {}),
              actor: { userId, ip: req.ip },
              ...(b.dbUser ? { dbUser: b.dbUser } : {}),
              ...(b.dbPassword ? { dbPassword: b.dbPassword } : {}),
            },
            log,
          ),
      );
      rec(
        req,
        'start',
        src.title,
        'ok',
        { kind: b.kind, dbMode: b.database.mode, overwrite: b.overwrite === true },
        vm.id,
      );
      reply.code(202);
      return toPublicJob(job, false);
    },
  );

  /** Unduh dump database (.sql.gz) untuk diimpor manual di panel AWS. Dialirkan, tidak disimpan di server panel. */
  app.get(
    '/api/vms/:vmId/aws-copy/dump',
    { config: rateLimit(10), onRequest: requireAdmin },
    async (req, reply) => {
      const { vm } = access(req);
      const { database } = z.object({ database: dbName }).parse(req.query);
      const lease = await ctx.pool.acquire(vm.id, sshTargetFor(ctx, vm));
      try {
        const d = new MysqlDriver(lease.client, privOpts(vm));
        const info = await d.info();
        if (!info.managed)
          throw new AppError(
            409,
            'engine_unavailable',
            info.problem ?? 'Database belum bisa dikelola panel di CT ini.',
          );
        if (!(await d.listDatabases()).some((x) => x.name === database))
          throw new AppError(404, 'db_unknown', 'Database tidak ditemukan. Muat ulang daftar.');
        const { stream, done } = await d.exportSql(database);
        const gzip = createGzip();
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        reply
          .header('Content-Type', 'application/gzip')
          .header('Content-Disposition', `attachment; filename="${database}-${stamp}.sql.gz"`)
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'no-store');
        rec(req, 'dump', database, 'ok', undefined, vm.id);
        done.catch((e) => {
          ctx.log?.warn({ err: (e as Error).message }, 'dump gagal');
          reply.raw.destroy(); // putuskan koneksi agar unduhan terpotong tidak terlihat sukses
        });
        reply.raw.on('close', () => {
          stream.destroy();
          lease.release();
        });
        stream.pipe(gzip);
        return reply.send(gzip);
      } catch (e) {
        lease.release();
        throw e;
      }
    },
  );
}
