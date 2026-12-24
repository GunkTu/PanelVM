import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actor, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, forbidden } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess, type VmRow } from '../../rbac/index.js';
import { toPublicJob } from '../jobs/service.js';
import { loadSource, DB_NAME_RE } from './plan.js';
import { planPull, runPull } from './pull.js';
import { validatePullPaths } from './pullguard.js';
import { loadTarget, notConfigured } from './target.js';

const vmParams = z.object({ vmId: z.string().uuid() });
const kind = z.enum(['site', 'app']);
const dbName = z
  .string()
  .regex(DB_NAME_RE, 'Nama database hanya boleh huruf, angka, garis bawah, $ dan tanda hubung.');

const planQuery = z.object({
  kind,
  id: z.string().uuid(),
  /** Daftar folder dipisah koma; tidak dikirim = saran bawaan, string kosong = tanpa berkas. */
  paths: z.string().max(1000).optional(),
  /** Epoch milidetik; 0 = semua berkas; tidak dikirim = saran bawaan. */
  since: z.coerce.number().int().min(0).max(9_999_999_999_999).optional(),
  database: dbName.optional(),
});

const startBody = z.object({
  kind,
  id: z.string().uuid(),
  /** Database di CT yang ditimpa dengan dump dari AWS; null = database tidak ditarik. */
  database: dbName.nullable().default(null),
  paths: z.array(z.string().max(200)).max(10).default([]),
  since: z.number().int().positive().max(9_999_999_999_999).nullable().default(null),
  /** Bekukan situs di AWS (mode pemeliharaan) selama penarikan. */
  freeze: z.boolean().default(true),
  /** Admin mengetik domain situs untuk menyetujui penimpaan. Dicocokkan di server. */
  confirm: z.string().max(253),
});

/**
 * "Tarik dari AWS": mengembalikan data terbaru dari AWS ke CT setelah perbaikan. SEMUA endpoint khusus admin
 * (dicek di server). Ini menimpa database CT, jadi butuh konfirmasi dengan mengetik domain situs, dicadangkan lebih
 * dulu, dan hanya diizinkan bila situs memang sedang melayani pengunjung di AWS.
 */
export function awsPullRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(db, user, vmId, 'sites'), userId: user.id };
  };

  /** Pratinjau: keadaan situs di AWS, database di CT, dan selisih jumlah baris. Hanya baca di kedua sisi. */
  app.get(
    '/api/vms/:vmId/aws-pull/plan',
    { config: rateLimit(20), onRequest: requireAdmin },
    async (req) => {
      const { vm } = access(req);
      const q = planQuery.parse(req.query);
      const src = loadSource(ctx, vm, q.kind, q.id);
      return planPull(ctx, vm, src, {
        ...(q.paths === undefined ? {} : { paths: validatePullPaths(q.paths.split(',')) }),
        ...(q.since === undefined ? {} : { sinceMs: q.since === 0 ? null : q.since }),
        database: q.database ?? null,
      });
    },
  );

  /** Mulai penarikan (job latar belakang, satu per VM). */
  app.post(
    '/api/vms/:vmId/aws-pull',
    { config: rateLimit(5), onRequest: requireAdmin },
    async (req, reply) => {
      const { vm, userId } = access(req);
      const user = actor(req);
      // requireAdmin sudah menolak selain admin; diulang di sini agar aturannya tetap berlaku bila guard rute berubah.
      if (user.role !== 'admin')
        throw forbidden('Hanya admin yang boleh menarik data dari AWS dan menimpa data di CT.');
      const b = startBody.parse(req.body);
      const src = loadSource(ctx, vm, b.kind, b.id);
      const paths = validatePullPaths(b.paths);
      if (b.confirm.trim().toLowerCase() !== src.domain.toLowerCase())
        throw new AppError(
          400,
          'pull_confirm',
          `Ketik domain situs persis (${src.domain}) untuk menyetujui penimpaan data di CT.`,
        );
      if (!b.database && paths.length === 0)
        throw new AppError(
          400,
          'pull_empty',
          'Tidak ada yang dipilih untuk ditarik. Pilih database dan/atau folder berkas, lalu coba lagi.',
        );
      const t = loadTarget(db);
      if (!t) throw notConfigured();
      if (!t.host_key_fingerprint)
        throw new AppError(
          409,
          'aws_not_approved',
          'Host key server AWS belum disetujui. Buka Admin > Server AWS, setujui fingerprint-nya, lalu coba lagi.',
        );

      const job = ctx.jobs.start(
        {
          vmId: vm.id,
          userId,
          ip: req.ip,
          kind: 'aws_pull',
          title: `Tarik dari AWS: ${src.title}`,
          vmName: vm.name,
        },
        (log) =>
          runPull(
            ctx,
            vm,
            {
              src,
              homeDb: b.database,
              paths,
              sinceMs: b.since,
              freeze: b.freeze,
              actor: { userId, ip: req.ip },
            },
            log,
          ),
      );
      audit.record({
        userId,
        vmId: vm.id,
        ip: req.ip,
        action: 'awscopy.pull-start',
        target: src.title,
        result: 'ok',
        meta: {
          kind: b.kind,
          database: b.database,
          paths: paths.length,
          since: b.since,
          freeze: b.freeze,
        },
      });
      reply.code(202);
      return toPublicJob(job, false);
    },
  );
}
