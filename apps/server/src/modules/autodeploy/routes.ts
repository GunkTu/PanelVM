/**
 * Deploy Otomatis: pengguna memberi nama + source (zip/tar atau URL Git); panel mengambil source ke folder staging
 * di VM, mengenali jenis proyek (Laravel/PHP/statis/Node/Python), memeriksa dependensi yang harus dipasang, lalu
 * (setelah pengguna meninjau rencana) memasang dependensi dan men-deploy-nya.
 *
 * Dua fase: (1) analisis, sebuah job yang mengisi sesi di memori; (2) deploy, job kedua yang dihitung ulang dari
 * kondisi VM terbaru. Sesi hanya hidup di memori panel (terikat user + VM, kedaluwarsa 2 jam); berkas sementara di VM
 * dibersihkan saat sesi dibuang atau setelah 1 hari. Fitur Situs Web/Proyek yang sudah ada tidak diubah: hasil deploy
 * tercatat sebagai baris situs (`sites`) atau proyek (`vm_tasks`) biasa.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actor, requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess, type VmModule, type VmRow } from '../../rbac/index.js';
import { execRemote, type ExecResult } from '../../ssh/exec.js';
import type { Lease } from '../../ssh/pool.js';
import { Sftp } from '../files/sftp.js';
import { toPublicJob } from '../jobs/service.js';
import { MysqlDriver } from '../databases/mysql.js';
import { dbIdentifier, generateDbPassword, RESERVED_NAMES } from '../databases/validate.js';
import { buildPlan, runSteps } from '../software/install.js';
import { parseOsRelease } from '../software/status.js';
import { DOC_ROOT_RE, DOMAIN_RE, siteRoot } from '../sites/nginx.js';
import { siteLimitMessage, siteQuota, siteQuotaFull } from '../sites/quota.js';
import { nextPublicPort, portProblem, takenPorts } from '../sites/ports.js';
import { dbNameFromDomain, setEnvVars } from '../sites/envfile.js';
import { stepOwner } from '../sites/deploy.js';
import { WEB_SERVERS } from '../sites/webserver.js';
import {
  appRoot,
  commandProblem,
  envFileContent,
  MAX_ENV_VARS,
  NAME_RE,
  nextFreePort,
  PORT_MAX,
  PORT_MIN,
  proxyConfPath,
  serializeSetup,
} from '../tasks/spec.js';
import { privOpts, withVm } from '../vms/service.js';
import { analyzeSnapshot, parseSnapshot, SNAPSHOT_SCRIPT, type Analysis } from './detect.js';
import {
  collectVmState,
  installSteps,
  planDeploy,
  type Choices,
  type DeployPlan,
  type VmState,
} from './plan.js';
import { registerUpdateRoutes } from './update-routes.js';
import {
  appSetupCommands,
  appSteps,
  phpFinishSteps,
  siteCopySteps,
  siteInfraSteps,
  STAGE_RE,
  stageDirOf,
  STALE_STAGE_ARGV,
  staticBuildSteps,
  writeFileSteps,
} from './steps.js';

const vmParams = z.object({ vmId: z.string().uuid() });
const idParams = z.object({
  vmId: z.string().uuid(),
  id: z.string().regex(/^[0-9a-f]{12}$/, 'Sesi deploy tidak valid.'),
});

const SESSION_TTL_MS = 2 * 60 * 60_000;
const MAX_SESSIONS_PER_USER_VM = 5;

export type SessionStatus = 'staging' | 'ready' | 'failed' | 'deploying' | 'done';
type Status = SessionStatus;

/** Proyek terdaftar yang sedang diperbarui oleh sesi ini (sesi "Perbarui"); sesi deploy baru tidak punya target. */
export interface SessionTarget {
  ref: string;
  kind: 'site' | 'app';
  id: string;
  name: string;
  label: string;
  /** Folder proyek dan berkas .env di VM (untuk tautan File Manager di UI). */
  path: string;
  envPath: string | null;
}

export interface Session {
  id: string;
  userId: string;
  vmId: string;
  name: string;
  source:
    { kind: 'zip'; filename: string; bytes: number } | { kind: 'git'; url: string; branch: string };
  status: Status;
  error: string | null;
  stage: string;
  sourceDir: string | null;
  analysis: Analysis | null;
  jobId: string | null;
  deployJobId: string | null;
  /** Sudah ada situs/proyek yang dibuat oleh deploy ini (percobaan ulang otomatis tidak aman lagi). */
  created: boolean;
  /** Proyek yang diperbarui; null = deploy baru. */
  target: SessionTarget | null;
  result: {
    kind: 'site' | 'app';
    id: string;
    name: string;
    domain: string | null;
    port: number | null;
    /** Situs ini dijadikan situs utama Nginx (juga terbuka lewat IP VM). */
    main: boolean;
    /** Port akses tambahan (http://IP-VM:port); null = tidak ada. */
    accessPort: number | null;
    /** Deploy berhasil tetapi ada yang perlu ditindaklanjuti (mis. data awal gagal diisi). */
    warning?: string;
  } | null;
  touched: number;
}

const nameField = z
  .string()
  .trim()
  .regex(NAME_RE, 'Nama 2-31 karakter: huruf kecil di awal, lalu huruf kecil, angka, atau -.');
const domainField = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DOMAIN_RE, 'Domain tidak valid. Contoh: blog.contoh.com (huruf kecil, tanpa http://).');
const gitUrl = z
  .string()
  .trim()
  .max(300)
  .regex(
    /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~/-]+$/i,
    'URL harus https:// tanpa kredensial, contoh https://github.com/user/repo.git',
  );
const branch = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'Nama branch tidak valid.');

const uploadQuery = z.object({ name: nameField, filename: z.string().min(1).max(255) });
const gitBody = z.object({ name: nameField, url: gitUrl, branch: branch.default('main') });

/** Domain kosong dari formulir dianggap "tidak diisi". */
const optionalDomain = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  domainField.nullable().optional(),
);
const choicesShape = {
  domain: optionalDomain,
  phpVersion: z
    .string()
    .regex(/^[5-9]\.\d$/, 'Versi PHP tidak valid.')
    .optional(),
  webServer: z.enum(['nginx', 'apache']).optional(),
  migrate: z.boolean().optional(),
  optimize: z.boolean().optional(),
  createDb: z.boolean().optional(),
  buildFrontend: z.boolean().optional(),
  seed: z.boolean().optional(),
  /** Jadikan situs utama Nginx. Bila tidak dikirim: ya, selama ditawarkan (lihat defaultSiteView). */
  makeDefault: z.boolean().optional(),
  /** Port akses tambahan: "auto" (bawaan), "none", atau angka pilihan pengguna (diperiksa lagi di server). */
  port: z.union([z.literal('auto'), z.literal('none'), z.number().int()]).optional(),
};
const planBody = z.object(choicesShape);
const startBody = z.object({
  ...choicesShape,
  /** Variabel lingkungan aplikasi Node/Python (nilai rahasia diketik pengguna; tidak dicatat). */
  env: z
    .array(z.object({ key: z.string().max(64), value: z.string().max(500) }))
    .max(MAX_ENV_VARS)
    .default([]),
});

const toChoices = (b: z.infer<typeof planBody>): Choices => ({
  domain: b.domain ?? null,
  ...(b.phpVersion ? { phpVersion: b.phpVersion } : {}),
  ...(b.webServer ? { webServer: b.webServer } : {}),
  ...(b.migrate !== undefined ? { migrate: b.migrate } : {}),
  ...(b.optimize !== undefined ? { optimize: b.optimize } : {}),
  ...(b.createDb !== undefined ? { createDb: b.createDb } : {}),
  ...(b.buildFrontend !== undefined ? { buildFrontend: b.buildFrontend } : {}),
  ...(b.seed !== undefined ? { seed: b.seed } : {}),
  exposePort: b.port !== 'none',
});

const userMessage = (e: unknown): string =>
  e instanceof AppError
    ? e.message
    : 'Proses gagal karena kesalahan tak terduga. Lihat log proses untuk rinciannya, lalu coba lagi.';

/** Analisis untuk browser: tanpa isi berkas pembungkus (hanya namanya). */
const publicAnalysis = (a: Analysis) => ({
  ...a,
  python: a.python
    ? { ...a.python, shim: a.python.shim ? { file: a.python.shim.file } : null }
    : null,
});

/** Perkakas sesi yang dibagi ke rute pembaruan (update-routes.ts) supaya satu penyimpanan sesi dipakai bersama. */
export interface SessionKit {
  sessions: Map<string, Session>;
  maxBytes: number;
  access: (req: FastifyRequest) => { vm: VmRow; userId: string };
  canUse: (req: FastifyRequest, vm: VmRow, module: VmModule) => boolean;
  rec: (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    action: string,
    target: string,
    result?: 'ok' | 'fail',
    meta?: Record<string, unknown>,
  ) => void;
  exec: (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    extra?: { stdin?: string; timeoutMs?: number; maxBytes?: number },
  ) => Promise<ExecResult>;
  getSession: (req: FastifyRequest, vm: VmRow, userId: string) => Session;
  publicSession: (s: Session) => unknown;
  removeStage: (vm: VmRow, stage: string) => Promise<void>;
  beginUpload: (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    name: string,
    filename: string,
    target: SessionTarget | null,
  ) => Promise<unknown>;
  beginGit: (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    name: string,
    url: string,
    branchName: string,
    target: SessionTarget | null,
  ) => unknown;
  userMessage: (e: unknown) => string;
}

export function autoDeployRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;
  const maxBytes = ctx.env.MAX_UPLOAD_MB * 1024 * 1024;
  const sessions = new Map<string, Session>();

  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(db, user, vmId, 'sites'), userId: user.id };
  };
  const canUse = (req: FastifyRequest, vm: VmRow, module: VmModule): boolean => {
    try {
      assertVmAccess(db, actor(req), vm.id, module);
      return true;
    } catch {
      return false;
    }
  };
  const rec = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    action: string,
    target: string,
    result: 'ok' | 'fail' = 'ok',
    meta?: Record<string, unknown>,
  ) =>
    audit.record({
      userId,
      vmId: vm.id,
      ip: req.ip,
      action: `autodeploy.${action}`,
      target,
      result,
      meta,
    });
  const exec = (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    extra: { stdin?: string; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<ExecResult> => execRemote(lease.client, argv, { ...privOpts(vm), ...extra });

  const getSession = (req: FastifyRequest, vm: VmRow, userId: string): Session => {
    const { id } = idParams.parse(req.params);
    const s = sessions.get(id);
    if (!s || s.vmId !== vm.id || s.userId !== userId) throw notFound('Sesi deploy otomatis');
    s.touched = Date.now();
    return s;
  };

  const publicSession = (s: Session) => ({
    id: s.id,
    name: s.name,
    source:
      s.source.kind === 'zip'
        ? { kind: 'zip' as const, filename: s.source.filename, bytes: s.source.bytes }
        : { kind: 'git' as const, url: s.source.url, branch: s.source.branch },
    status: s.status,
    error: s.error,
    jobId: s.jobId,
    deployJobId: s.deployJobId,
    analysis: s.analysis ? publicAnalysis(s.analysis) : null,
    result: s.result,
    created: s.created,
    target: s.target
      ? {
          ref: s.target.ref,
          kind: s.target.kind,
          name: s.target.name,
          label: s.target.label,
          path: s.target.path,
          envPath: s.target.envPath,
        }
      : null,
  });

  /** Hapus folder staging di VM (hanya yang namanya cocok pola buatan panel). Best effort. */
  const removeStage = async (vm: VmRow, stage: string): Promise<void> => {
    if (!STAGE_RE.test(stage)) return;
    await withVm(ctx, vm, (lease) => exec(vm, lease, ['rm', '-rf', '--', stage])).catch(
      () => undefined,
    );
  };

  // Sesi yang tidak disentuh 2 jam dibuang (beserta berkas sementaranya di VM).
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      if (s.status === 'staging' || s.status === 'deploying') continue;
      if (now - s.touched < SESSION_TTL_MS) continue;
      sessions.delete(s.id);
      const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(s.vmId) as VmRow | undefined;
      if (vm && s.status !== 'done') void removeStage(vm, s.stage);
    }
  }, 10 * 60_000);
  sweep.unref();
  app.addHook('onClose', (_instance, done) => {
    clearInterval(sweep);
    done();
  });

  // --- Fase 1: staging + analisis -----------------------------------------------------------------------------

  const newSession = (
    vm: VmRow,
    userId: string,
    name: string,
    source: Session['source'],
    target: SessionTarget | null = null,
  ): Session => {
    // Hanya sesi yang masih memegang berkas sementara di VM yang dihitung; yang selesai atau gagal tidak.
    const mine = [...sessions.values()].filter(
      (x) =>
        x.userId === userId &&
        x.vmId === vm.id &&
        (x.status === 'staging' || x.status === 'ready' || x.status === 'deploying'),
    );
    if (mine.length >= MAX_SESSIONS_PER_USER_VM)
      throw new AppError(
        409,
        'too_many_sessions',
        `Ada ${mine.length} sesi deploy otomatis yang belum selesai di VM ini. Lanjutkan atau hapus salah satunya, lalu coba lagi.`,
      );
    const id = randomBytes(6).toString('hex');
    const s: Session = {
      id,
      userId,
      vmId: vm.id,
      name,
      source,
      status: 'staging',
      error: null,
      stage: stageDirOf(id),
      sourceDir: null,
      analysis: null,
      jobId: null,
      deployJobId: null,
      created: false,
      target,
      result: null,
      touched: Date.now(),
    };
    sessions.set(id, s);
    return s;
  };

  /** Job staging: ambil source, ratakan folder tunggal, baca snapshot, analisis. */
  const startStaging = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    s: Session,
    archive: { path: string; zip: boolean } | null,
    canSoftware: boolean,
  ) => {
    const src = `${s.stage}/src`;
    return ctx.jobs.start(
      {
        vmId: vm.id,
        userId,
        ip: req.ip,
        kind: 'deploy',
        title: s.target ? `Analisis pembaruan ${s.name}` : `Analisis ${s.name}`,
        vmName: vm.name,
      },
      (log) =>
        withVm(ctx, vm, async (lease) => {
          try {
            await exec(vm, lease, STALE_STAGE_ARGV).catch(() => undefined);
            const need = s.source.kind === 'git' ? 'git' : archive?.zip ? 'unzip' : null;
            if (
              need &&
              (await exec(vm, lease, ['sh', '-c', 'command -v "$1"', 'sh', need])).code !== 0
            ) {
              if (!canSoftware)
                throw new AppError(
                  409,
                  'tool_missing',
                  `Perintah ${need} belum ada di VM, dan modul Aplikasi tidak aktif untuk memasangnya. Minta admin memasang "Alat dasar" atau mengaktifkan modul Aplikasi.`,
                );
              log(`Perintah ${need} belum ada; memasang Alat dasar dulu.\n`);
              const os = parseOsRelease((await exec(vm, lease, ['cat', '/etc/os-release'])).stdout);
              await runSteps(
                lease.client,
                privOpts(vm),
                buildPlan({ item: 'base-tools' }, os, { phpVersions: [], pgVersions: [] }).steps,
                log,
              );
            }
            await runSteps(
              lease.client,
              privOpts(vm),
              [
                { title: 'Siapkan folder sementara', argv: ['mkdir', '-p', '--', s.stage] },
                { title: 'Batasi izin folder sementara', argv: ['chmod', '700', '--', s.stage] },
                s.source.kind === 'git'
                  ? {
                      title: `Clone ${s.source.url} (branch ${s.source.branch})`,
                      argv: [
                        'git',
                        'clone',
                        '--depth',
                        '1',
                        '--branch',
                        s.source.branch,
                        '--',
                        s.source.url,
                        src,
                      ],
                      env: { GIT_TERMINAL_PROMPT: '0' },
                      timeoutMs: 10 * 60_000,
                    }
                  : archive!.zip
                    ? {
                        title: 'Ekstrak arsip zip',
                        argv: ['unzip', '-q', '-o', archive!.path, '-d', src],
                        timeoutMs: 10 * 60_000,
                      }
                    : {
                        title: 'Ekstrak arsip tar',
                        argv: [
                          'sh',
                          '-c',
                          'mkdir -p "$2" && tar -xf "$1" -C "$2"',
                          'sh',
                          archive!.path,
                          src,
                        ],
                        timeoutMs: 10 * 60_000,
                      },
              ],
              log,
            );
            await exec(vm, lease, ['rm', '-rf', '--', `${src}/__MACOSX`]);
            const entries = (await exec(vm, lease, ['ls', '-A', '--', src])).stdout
              .split('\n')
              .filter(Boolean);
            if (entries.length === 0)
              throw new AppError(
                422,
                'empty_source',
                'Source code kosong. Periksa arsip atau repositori Anda lalu coba lagi.',
              );
            let dir = src;
            const only = entries[0]!;
            if (
              entries.length === 1 &&
              /^[A-Za-z0-9._@+ -]{1,200}$/.test(only) &&
              !only.startsWith('-') &&
              (await exec(vm, lease, ['test', '-d', `${src}/${only}`])).code === 0
            ) {
              dir = `${src}/${only}`;
              log(`\nArsip berisi satu folder ("${only}"); isinya dipakai sebagai root proyek.\n`);
            }
            s.sourceDir = dir;

            const token = randomBytes(8).toString('hex');
            const r = await exec(vm, lease, ['sh', '-c', SNAPSHOT_SCRIPT, 'sh', dir, token], {
              timeoutMs: 60_000,
              maxBytes: 16 * 1024 * 1024,
            });
            if (r.code !== 0)
              throw new AppError(
                502,
                'snapshot_failed',
                'Panel gagal membaca isi source di VM. Coba lagi; bila terus gagal, periksa ruang disk dan koneksi VM.',
              );
            const a = analyzeSnapshot(parseSnapshot(r.stdout, token));
            s.analysis = a;
            log(`\n[Hasil analisis] ${a.label}\n`);
            for (const h of a.hints) log(`- ${h}\n`);
            for (const w of a.warnings) log(`[peringatan] ${w}\n`);
            for (const p of a.problems) log(`[masalah] ${p}\n`);
            s.status = 'ready';
            s.touched = Date.now();
          } catch (e) {
            s.status = 'failed';
            s.error = userMessage(e);
            await exec(vm, lease, ['rm', '-rf', '--', s.stage]).catch(() => undefined);
            throw e;
          } finally {
            if (archive)
              await exec(vm, lease, ['rm', '-f', '--', archive.path]).catch(() => undefined);
          }
        }),
    );
  };

  const startError = (s: Session, e: unknown): never => {
    sessions.delete(s.id);
    throw e;
  };

  /** Sesi pembaruan hanya dipakai oleh rute update (rencana dan eksekusinya berbeda dari deploy baru). */
  const refuseUpdateSession = (s: Session): void => {
    if (s.target)
      throw new AppError(
        409,
        'wrong_flow',
        'Sesi ini untuk memperbarui proyek yang sudah ada. Gunakan tombol "Perbarui sekarang" di halaman tinjauan pembaruan.',
      );
  };

  app.get('/api/vms/:vmId/autodeploy', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const items = [...sessions.values()]
      .filter((s) => s.vmId === vm.id && s.userId === userId)
      .map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        label: s.analysis?.label ?? null,
        update: s.target !== null,
        touched: s.touched,
      }));
    return { items };
  });

  /** Unggah arsip ke VM (streaming) lalu mulai job analisis. Dipakai deploy baru dan pembaruan proyek. */
  const beginUpload = async (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    name: string,
    filename: string,
    target: SessionTarget | null,
  ) => {
    const lower = filename.toLowerCase();
    const zip = lower.endsWith('.zip');
    if (!zip && !/\.(tar\.gz|tgz|tar)$/.test(lower))
      throw new AppError(400, 'bad_archive', 'Format didukung: .zip, .tar.gz, .tgz, .tar.');
    if (ctx.jobs.hasRunning(vm.id))
      throw new AppError(
        409,
        'job_running',
        'Masih ada proses lain yang berjalan di VM ini. Tunggu sampai selesai, lalu unggah lagi.',
      );
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (!Number.isFinite(declared))
      throw new AppError(
        411,
        'length_required',
        'Ukuran file tidak diketahui. Unggah lewat halaman Deploy Otomatis.',
      );
    if (declared > maxBytes)
      throw new AppError(
        413,
        'too_large',
        `Arsip melebihi batas ${ctx.env.MAX_UPLOAD_MB} MB. Hapus folder vendor/node_modules dari arsip (akan dipasang ulang otomatis), atau pakai sumber Git.`,
      );
    const s = newSession(vm, userId, name, { kind: 'zip', filename, bytes: 0 }, target);
    const archive = {
      path: `/tmp/panel-autodeploy-${s.id}${zip ? '.zip' : lower.endsWith('.tar') ? '.tar' : '.tar.gz'}`,
      zip,
    };
    let received = 0;
    try {
      // Unggah streaming ke /tmp di VM (SFTP), tanpa menampung di memori panel.
      await withVm(ctx, vm, async (lease) => {
        const sftp = new Sftp(await lease.sftp());
        const limiter = new Transform({
          transform(chunk: Buffer, _e, cb) {
            received += chunk.length;
            if (received > maxBytes)
              return cb(
                new AppError(413, 'too_large', `Arsip melebihi batas ${ctx.env.MAX_UPLOAD_MB} MB.`),
              );
            cb(null, chunk);
          },
        });
        try {
          await pipeline(
            req.body as Readable,
            limiter,
            sftp.raw.createWriteStream(archive.path, { flags: 'wx', mode: 0o600 }),
          );
        } catch (e) {
          await sftp.unlink(archive.path).catch(() => undefined);
          throw e instanceof AppError
            ? e
            : new AppError(502, 'upload_failed', 'Unggah ke VM terputus. Coba lagi.');
        }
      });
      s.source = { kind: 'zip', filename, bytes: received };
      const job = startStaging(req, vm, userId, s, archive, canUse(req, vm, 'software'));
      s.jobId = job.id;
      rec(req, vm, userId, target ? 'update_analyze' : 'analyze', name, 'ok', {
        source: 'zip',
        bytes: received,
      });
      return { session: publicSession(s), job: toPublicJob(job, false) };
    } catch (e) {
      return startError(s, e);
    }
  };

  /** Clone repositori Git ke staging lalu mulai job analisis. Dipakai deploy baru dan pembaruan proyek. */
  const beginGit = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    name: string,
    url: string,
    branchName: string,
    target: SessionTarget | null,
  ) => {
    if (ctx.jobs.hasRunning(vm.id))
      throw new AppError(
        409,
        'job_running',
        'Masih ada proses lain yang berjalan di VM ini. Tunggu sampai selesai, lalu coba lagi.',
      );
    const s = newSession(vm, userId, name, { kind: 'git', url, branch: branchName }, target);
    try {
      const job = startStaging(req, vm, userId, s, null, canUse(req, vm, 'software'));
      s.jobId = job.id;
      // Audit hanya mencatat host (URL repositori bisa memuat path privat).
      rec(req, vm, userId, target ? 'update_analyze' : 'analyze', name, 'ok', {
        source: 'git',
        host: new URL(url).host,
      });
      return { session: publicSession(s), job: toPublicJob(job, false) };
    } catch (e) {
      return startError(s, e);
    }
  };

  app.post(
    '/api/vms/:vmId/autodeploy/upload',
    { config: rateLimit(10), onRequest: requireActive, bodyLimit: maxBytes },
    async (req) => {
      const { vm, userId } = access(req);
      const q = uploadQuery.parse(req.query);
      return beginUpload(req, vm, userId, q.name, q.filename, null);
    },
  );

  app.post(
    '/api/vms/:vmId/autodeploy/git',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = gitBody.parse(req.body);
      return beginGit(req, vm, userId, b.name, b.url, b.branch, null);
    },
  );

  app.get('/api/vms/:vmId/autodeploy/:id', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    return { session: publicSession(getSession(req, vm, userId)) };
  });

  // --- Rencana ------------------------------------------------------------------------------------------------

  const domainTaken = (vm: VmRow, domain: string): boolean =>
    !!db.prepare('SELECT 1 AS ok FROM sites WHERE vm_id = ? AND domain = ?').get(vm.id, domain) ||
    !!db.prepare('SELECT 1 AS ok FROM vm_tasks WHERE vm_id = ? AND domain = ?').get(vm.id, domain);
  const usedPorts = (vm: VmRow): number[] =>
    (
      db.prepare('SELECT port FROM vm_tasks WHERE vm_id = ? AND port IS NOT NULL').all(vm.id) as {
        port: number;
      }[]
    ).map((r) => r.port);

  /** Apakah situs ini bisa/akan dijadikan situs utama Nginx, dan penjelasannya untuk pengguna. */
  interface DefaultSiteView {
    offered: boolean;
    chosen: boolean;
    note: string | null;
  }

  /** Port akses tambahan yang akan dipakai, untuk ditampilkan dan dipakai saat deploy. */
  interface AccessPortView {
    offered: boolean;
    /** null = tidak ada port tambahan. */
    port: number | null;
    /** Port yang akan dipilih mode otomatis. */
    suggested: number | null;
    note: string | null;
  }

  interface PlanView {
    plan: DeployPlan;
    state: VmState;
    blockers: string[];
    port: number | null;
    defaultSite: DefaultSiteView;
    accessPort: AccessPortView;
  }

  /**
   * Port akses: situs utama sudah terbuka di port 80, jadi mode otomatis baru menambah port (mulai 8001) untuk web
   * berikutnya. Bentrok diperiksa terhadap catatan panel dan port yang sedang didengarkan di VM.
   */
  function accessPortView(
    vm: VmRow,
    state: VmState,
    kind: 'site' | 'app' | null,
    plan: DeployPlan,
    wanted: 'auto' | 'none' | number | undefined,
    isMain: boolean,
  ): AccessPortView & { blocker?: string } {
    const none: AccessPortView = { offered: false, port: null, suggested: null, note: null };
    if (!kind) return none;
    const has = (id: string) => state.status.items.some((i) => i.id === id && i.installed);
    if (kind === 'app' && has('apache') && !has('nginx')) {
      const note = 'Port akses untuk Node.js/Python butuh Nginx, sedangkan VM ini memakai Apache.';
      return typeof wanted === 'number' ? { ...none, note, blocker: note } : { ...none, note };
    }
    if (kind === 'site' && !plan.chosen.webServer) return none;
    const taken = takenPorts(db, vm.id);
    for (const p of state.listening ?? []) taken.add(p);
    const suggested = nextPublicPort(taken, vm.ssh_port);
    const view: AccessPortView = { offered: true, port: null, suggested, note: null };
    const mode = wanted ?? 'auto';
    if (mode === 'none') return view;
    if (mode === 'auto') {
      if (isMain) return view;
      return suggested === null
        ? { ...view, note: 'Tidak ada port kosong untuk mode otomatis. Isi port sendiri.' }
        : { ...view, port: suggested };
    }
    const problem =
      portProblem(mode, vm.ssh_port) ??
      (taken.has(mode) ? `Port ${mode} sudah dipakai di VM ini. Pilih port lain.` : null);
    return problem ? { ...view, blocker: problem } : { ...view, port: mode };
  }

  /** Sisipkan langkah "jadikan situs utama" tepat setelah langkah menyiapkan situs, bila dipilih. */
  const withMainSiteStep = (steps: string[], chosen: boolean): string[] => {
    if (!chosen) return steps;
    const at = steps.findIndex((x) => x.startsWith('Menyiapkan situs'));
    if (at < 0) return steps;
    return [
      ...steps.slice(0, at + 1),
      'Menjadikan situs ini situs utama Nginx (halaman bawaan "Welcome to nginx" dinonaktifkan, tidak dihapus).',
      ...steps.slice(at + 1),
    ];
  };

  /**
   * Situs utama (default_server) hanya untuk situs Nginx dan hanya satu per VM. Deploy ini TIDAK menggantikan situs
   * utama yang sudah ada; menggantinya tetap lewat Situs Web > Kelola > Jadikan situs utama.
   */
  function defaultSiteView(
    vm: VmRow,
    makesSite: boolean,
    server: 'nginx' | 'apache' | null,
    wanted: boolean | undefined,
  ): DefaultSiteView {
    const none: DefaultSiteView = { offered: false, chosen: false, note: null };
    if (!makesSite || !server) return none;
    if (server !== 'nginx')
      return {
        ...none,
        note: 'Situs utama baru tersedia untuk Nginx. Di Apache, situs ini dilayani lewat domainnya saja.',
      };
    const current = db
      .prepare('SELECT domain FROM sites WHERE vm_id = ? AND is_default = 1')
      .get(vm.id) as { domain: string } | undefined;
    if (current)
      return {
        ...none,
        note: `Situs utama VM ini sudah ada (${current.domain}) dan tidak diganti oleh deploy ini. Untuk menggantinya, pakai Situs Web, menu Kelola, Jadikan situs utama.`,
      };
    return { offered: true, chosen: wanted ?? true, note: null };
  }

  /** Hitung rencana dari kondisi VM terbaru dan pilihan pengguna, lalu tambahkan hal yang menghalangi deploy. */
  async function computePlan(
    req: FastifyRequest,
    vm: VmRow,
    s: Session,
    c: Choices,
    wantDefault?: boolean,
    wantPort?: 'auto' | 'none' | number,
  ): Promise<PlanView> {
    const a = s.analysis;
    if (!a) throw new AppError(409, 'not_ready', 'Analisis source belum selesai.');
    const canDb = canUse(req, vm, 'database');
    const canSoftware = canUse(req, vm, 'software');
    const state = await withVm(ctx, vm, (lease) => collectVmState(lease.client, privOpts(vm)));
    const plan = planDeploy(a, state, { ...c, ...(canDb ? {} : { createDb: false }) });
    const blockers = [...plan.blockers];
    const wantsDb = a.php?.siteKind === 'laravel' && a.php.db === 'mysql';
    if (wantsDb && !canDb)
      plan.warnings.push(
        'Modul Database tidak aktif untuk VM ini, jadi database tidak dibuat otomatis (migrasi dilewati). Minta admin mengaktifkannya, atau siapkan database manual.',
      );
    if ((plan.installs.length > 0 || plan.aptExtras.length > 0) && !canSoftware)
      blockers.push(
        'Deploy ini perlu memasang dependensi di VM, tetapi modul Aplikasi tidak aktif untuk akun/VM ini. Minta admin mengaktifkannya atau memasang dependensinya secara manual.',
      );
    const domain = c.domain ?? null;
    if (plan.domain === 'required' && !domain)
      blockers.push('Isi domain untuk situs ini (contoh: blog.contoh.com atau nama-situs.local).');
    if (plan.domain === 'none' && domain)
      blockers.push('Jenis proyek ini tidak memakai domain. Kosongkan kolom domain.');
    if (domain && domainTaken(vm, domain))
      blockers.push(`Domain ${domain} sudah dipakai situs atau proyek lain di VM ini.`);
    // Jenis yang membuat baris situs (PHP, statis) ikut batas situs per client, sama seperti menu Situs Web.
    // Proyek Node/Python tidak dihitung di batas itu (sama seperti tab Proyek lama).
    const makesSite = a.family === 'php' || a.family === 'static' || a.family === 'node-static';
    if (makesSite && actor(req).role === 'client') {
      const q = siteQuota(db, actor(req).id);
      if (siteQuotaFull(q)) blockers.push(siteLimitMessage(q));
    }
    if (plan.needWebServerChoice && !plan.chosen.webServer)
      blockers.push(
        'VM punya Nginx dan Apache sekaligus. Pilih web server yang dipakai situs ini.',
      );
    let port: number | null = null;
    if (a.family === 'node-server' || a.family === 'python') {
      if (
        db.prepare('SELECT 1 AS ok FROM vm_tasks WHERE vm_id = ? AND name = ?').get(vm.id, s.name)
      )
        blockers.push(
          `Nama "${s.name}" sudah dipakai proyek/jadwal lain di VM ini. Ulangi dengan nama berbeda.`,
        );
      port = nextFreePort(usedPorts(vm));
      if (port === null)
        blockers.push(`Semua port ${PORT_MIN}-${PORT_MAX} sudah terpakai oleh proyek lain.`);
    }
    const defaultSite = defaultSiteView(vm, makesSite, plan.chosen.webServer, wantDefault);
    const appFamily = a.family === 'node-server' || a.family === 'python';
    const { blocker, ...accessPort } = accessPortView(
      vm,
      state,
      makesSite ? 'site' : appFamily ? 'app' : null,
      plan,
      wantPort,
      defaultSite.chosen,
    );
    if (blocker) blockers.push(blocker);
    return { plan, state, blockers, port, defaultSite, accessPort };
  }

  app.post(
    '/api/vms/:vmId/autodeploy/:id/plan',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const s = getSession(req, vm, userId);
      refuseUpdateSession(s);
      if (s.status !== 'ready')
        throw new AppError(409, 'not_ready', 'Sesi ini belum siap ditinjau atau sudah selesai.');
      const pb = planBody.parse(req.body ?? {});
      const v = await computePlan(req, vm, s, toChoices(pb), pb.makeDefault, pb.port);
      const steps = withMainSiteStep(v.plan.steps, v.defaultSite.chosen);
      return {
        plan: {
          ...v.plan,
          blockers: v.blockers,
          defaultSite: v.defaultSite,
          accessPort: v.accessPort,
          steps:
            v.accessPort.port === null
              ? steps
              : [
                  ...steps,
                  `Membuka web juga di port ${v.accessPort.port} (http://IP-VM:${v.accessPort.port}).`,
                ],
        },
        os: v.state.os.pretty,
        suggestedDomain: `${s.name}.local`,
      };
    },
  );

  // --- Fase 2: deploy -----------------------------------------------------------------------------------------

  const insertSite = (
    vm: VmRow,
    domain: string,
    kind: 'laravel' | 'php' | 'static',
    phpVersion: string | null,
    server: 'nginx' | 'apache',
    docRootRel: string | null,
    isDefault = false,
    git: { url: string; branch: string } | null = null,
    listenOn: number | null = null,
  ): string => {
    const id = randomUUID();
    db.prepare(
      'INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, web_server, doc_root, is_default, created_at, git_url, git_branch, listen_port) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      vm.id,
      domain,
      kind,
      phpVersion,
      siteRoot(domain),
      server,
      docRootRel,
      isDefault ? 1 : 0,
      Date.now(),
      git?.url ?? null,
      git?.branch ?? null,
      listenOn,
    );
    return id;
  };

  /** Sumber Git sesi ini (disimpan di baris situs supaya formulir Perbarui terisi otomatis). */
  const gitOf = (s: Session): { url: string; branch: string } | null =>
    s.source.kind === 'git' ? { url: s.source.url, branch: s.source.branch } : null;

  /** Buat database + user khusus untuk Laravel (password acak, hanya ditulis ke .env, tidak dicatat). */
  async function createLaravelDb(
    vm: VmRow,
    lease: Lease,
    domain: string,
    log: (t: string) => void,
  ): Promise<Record<string, string>> {
    const d = new MysqlDriver(lease.client, privOpts(vm));
    const info = await d.info();
    if (!info.managed)
      throw new AppError(
        409,
        'engine_unavailable',
        info.problem ??
          'Database belum terpasang atau belum bisa dikelola panel. Periksa layanan MariaDB/MySQL di VM, lalu coba lagi.',
      );
    const existingDbs = new Set((await d.listDatabases()).map((x) => x.name));
    const existingUsers = new Set((await d.listUsers()).map((x) => x.name));
    let base = dbNameFromDomain(domain);
    if (RESERVED_NAMES.has(base)) base = `${base}_db`.slice(0, 28);
    let name = base;
    let user = `${name.slice(0, 29)}_u`;
    for (let n = 2; (existingDbs.has(name) || existingUsers.has(user)) && n < 20; n++) {
      name = `${base.slice(0, 25)}_${n}`;
      user = `${name.slice(0, 29)}_u`;
    }
    if (existingDbs.has(name) || existingUsers.has(user))
      throw new AppError(
        409,
        'db_exists',
        'Tidak menemukan nama database yang bebas. Hapus database yang tidak terpakai lewat menu Database, lalu coba lagi.',
      );
    dbIdentifier.parse(name);
    dbIdentifier.parse(user);
    const password = generateDbPassword();
    await d.createDatabase(name);
    try {
      await d.createUser(user, password);
      await d.grant(user, name, 'all');
    } catch (e) {
      await d.dropDatabase(name).catch(() => undefined);
      await d.dropUser(user).catch(() => undefined);
      throw e;
    }
    log(
      `Database "${name}" dan user "${user}" dibuat; kredensial ditulis ke .env (tidak ditampilkan).\n`,
    );
    audit.record({
      userId: null,
      vmId: vm.id,
      action: 'autodeploy.db_create',
      target: domain,
      result: 'ok',
      meta: { database: name, user },
    });
    return {
      DB_CONNECTION: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3306',
      DB_DATABASE: name,
      DB_USERNAME: user,
      DB_PASSWORD: password,
    };
  }

  const startBodyEnv = (env: { key: string; value: string }[]): string => {
    try {
      return envFileContent(env);
    } catch (e) {
      throw new AppError(400, 'bad_env', (e as Error).message);
    }
  };

  /** Pemeriksaan cepat di VM sebelum memasang apa pun: jangan menimpa folder/konfigurasi milik orang lain. */
  async function preflight(
    vm: VmRow,
    a: Analysis,
    plan: DeployPlan,
    domain: string | null,
    name: string,
  ): Promise<void> {
    await withVm(ctx, vm, async (lease) => {
      const exists = async (p: string) => (await exec(vm, lease, ['test', '-e', p])).code === 0;
      if (a.family === 'node-server' || a.family === 'python') {
        if ((await exec(vm, lease, ['test', '-d', '/run/systemd/system'])).code !== 0)
          throw new AppError(
            409,
            'no_systemd',
            'VM ini tidak memakai systemd, jadi aplikasi Node/Python tidak bisa dikelola dari panel. Gunakan terminal.',
          );
        const root = domain ? appRoot(domain) : `/var/www/${name}`;
        if (await exists(root))
          throw new AppError(
            409,
            'path_exists',
            `Folder ${root} sudah ada di VM. Pilih nama/domain lain atau hapus folder itu dulu lewat File Manager.`,
          );
        if (domain && (await exists(proxyConfPath(domain))))
          throw new AppError(
            409,
            'conf_exists',
            `Sudah ada konfigurasi Nginx untuk ${domain} di VM (bukan dari panel). Hapus atau ganti nama dulu lewat File Manager.`,
          );
      } else if (domain) {
        const root = siteRoot(domain);
        if (
          (
            await exec(vm, lease, [
              'sh',
              '-c',
              'test -d "$1" && test -n "$(ls -A "$1")"',
              'sh',
              root,
            ])
          ).code === 0
        )
          throw new AppError(
            409,
            'path_exists',
            `Folder ${root} sudah ada dan berisi file. Pilih domain lain, atau kosongkan folder itu lewat File Manager.`,
          );
        const ws = plan.chosen.webServer;
        if (ws && (await exists(WEB_SERVERS[ws].available(domain))))
          throw new AppError(
            409,
            'conf_exists',
            `Sudah ada konfigurasi ${WEB_SERVERS[ws].title} untuk ${domain} di VM (bukan dari panel). Hapus atau ganti nama dulu lewat File Manager.`,
          );
      }
    });
  }

  app.post(
    '/api/vms/:vmId/autodeploy/:id/start',
    { config: rateLimit(5), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const s = getSession(req, vm, userId);
      refuseUpdateSession(s);
      if (s.status !== 'ready' || !s.analysis || !s.sourceDir)
        throw new AppError(
          409,
          'not_ready',
          'Sesi ini belum siap di-deploy atau sudah selesai. Mulai lagi dari awal bila perlu.',
        );
      const b = startBody.parse(req.body ?? {});
      if (ctx.jobs.hasRunning(vm.id))
        throw new AppError(
          409,
          'job_running',
          'Masih ada proses lain yang berjalan di VM ini. Tunggu sampai selesai, lalu coba lagi.',
        );
      const a = s.analysis;
      const choices = toChoices(b);
      const view = await computePlan(req, vm, s, choices, b.makeDefault, b.port);
      if (view.blockers.length)
        throw new AppError(
          409,
          'plan_blocked',
          `Deploy belum bisa dimulai: ${view.blockers.join(' ')}`,
        );
      const plan = view.plan;
      const domain = choices.domain ?? null;
      // Diputuskan ulang di server (bukan dipercaya dari browser): hanya jadi situs utama bila memang ditawarkan.
      const makeDefault = view.defaultSite.chosen;
      const accessPort = view.accessPort.port;
      const appFamily = a.family === 'node-server' || a.family === 'python';
      const envContent = appFamily ? startBodyEnv(b.env) : '';
      await preflight(vm, a, plan, domain, s.name);

      const sourceDir = s.sourceDir;
      // Status berubah sinkron agar browser tidak sempat melihat "siap" setelah Deploy ditekan.
      const previousStatus = s.status;
      s.status = 'deploying';
      let job: ReturnType<typeof ctx.jobs.start>;
      try {
        job = ctx.jobs.start(
          {
            vmId: vm.id,
            userId,
            ip: req.ip,
            kind: 'deploy',
            title: `Deploy otomatis ${s.name}${domain ? ` (${domain})` : ''}`,
            vmName: vm.name,
          },
          async (log, ctl) => {
            s.status = 'deploying';
            try {
              await withVm(ctx, vm, async (lease) => {
                const opts = privOpts(vm);
                const run = (steps: Parameters<typeof runSteps>[2]) =>
                  runSteps(lease.client, opts, steps, log, ctl);

                const inst = installSteps(plan, view.state);
                if (inst.length) {
                  log('\n== Memasang dependensi ==\n');
                  await run(inst);
                }

                if (a.family === 'php' && a.php && domain) {
                  const p = a.php;
                  const v = plan.chosen.phpVersion;
                  const server = plan.chosen.webServer;
                  if (!v || !server)
                    throw new AppError(409, 'plan_blocked', 'Rencana deploy tidak lengkap.');
                  const kind = p.siteKind;
                  const rel =
                    kind === 'laravel' ||
                    !p.docRoot ||
                    p.docRoot === '.' ||
                    !DOC_ROOT_RE.test(p.docRoot)
                      ? null
                      : p.docRoot;
                  log('\n== Menyiapkan situs ==\n');
                  await run(
                    siteInfraSteps({
                      domain,
                      kind,
                      phpVersion: v,
                      server,
                      docRootRel: rel,
                      makeDefault,
                      port: accessPort,
                    }),
                  );
                  const siteId = insertSite(
                    vm,
                    domain,
                    kind,
                    v,
                    server,
                    rel,
                    makeDefault,
                    gitOf(s),
                    accessPort,
                  );
                  s.created = true;
                  s.result = {
                    kind: 'site',
                    id: siteId,
                    name: s.name,
                    domain,
                    port: null,
                    main: makeDefault,
                    accessPort,
                  };
                  log('\n== Menyalin source ==\n');
                  await run(siteCopySteps({ domain, sourceDir, laravel: kind === 'laravel' }));
                  if (kind === 'laravel') {
                    const envPath = `${siteRoot(domain)}/.env`;
                    const cur = await exec(vm, lease, ['cat', '--', envPath]);
                    const vars: Record<string, string> = {
                      APP_ENV: 'production',
                      APP_DEBUG: 'false',
                      ...(p.db === 'sqlite' ? { DB_CONNECTION: 'sqlite' } : {}),
                    };
                    if (plan.chosen.createDb)
                      Object.assign(vars, await createLaravelDb(vm, lease, domain, log));
                    await run(
                      writeFileSteps(
                        envPath,
                        setEnvVars(cur.code === 0 ? cur.stdout : '', vars),
                        '640',
                        'Perbarui .env (APP_ENV, APP_DEBUG, database)',
                      ),
                    );
                  }
                  log('\n== Menyiapkan aplikasi ==\n');
                  await run(
                    phpFinishSteps({
                      domain,
                      kind,
                      phpVersion: v,
                      composer: p.composer,
                      frontendBuild: plan.chosen.buildFrontend,
                      sqlite: p.db === 'sqlite',
                      migrate: plan.chosen.migrate,
                      optimize: plan.chosen.optimize,
                      seed: plan.chosen.seed,
                      seedNeedsDev: p.seedNeedsDev,
                      onSeedFail: () => {
                        if (s.result)
                          s.result.warning =
                            'Data awal (db:seed) gagal diisi. Situsnya sudah jalan; lihat log untuk penyebabnya, lalu jalankan lagi lewat menu situs > Artisan > db:seed.';
                      },
                    }),
                  );
                } else if ((a.family === 'static' || a.family === 'node-static') && domain) {
                  const server = plan.chosen.webServer;
                  if (!server)
                    throw new AppError(409, 'plan_blocked', 'Rencana deploy tidak lengkap.');
                  const out = a.staticDocRoot;
                  const rel = !out || out === '.' || !DOC_ROOT_RE.test(out) ? null : out;
                  log('\n== Menyiapkan situs ==\n');
                  await run(
                    siteInfraSteps({
                      domain,
                      kind: 'static',
                      phpVersion: null,
                      server,
                      docRootRel: rel,
                      makeDefault,
                      port: accessPort,
                    }),
                  );
                  const siteId = insertSite(
                    vm,
                    domain,
                    'static',
                    null,
                    server,
                    rel,
                    makeDefault,
                    gitOf(s),
                    accessPort,
                  );
                  s.created = true;
                  s.result = {
                    kind: 'site',
                    id: siteId,
                    name: s.name,
                    domain,
                    port: null,
                    main: makeDefault,
                    accessPort,
                  };
                  log('\n== Menyalin source ==\n');
                  await run(siteCopySteps({ domain, sourceDir, laravel: false }));
                  if (a.family === 'node-static' && a.node && rel) {
                    log('\n== Build ==\n');
                    await run(
                      staticBuildSteps({
                        domain,
                        outDir: rel,
                        hasBuild: a.node.hasBuild,
                        install:
                          a.node.install === 'ci'
                            ? 'npm ci --no-audit --no-fund'
                            : 'npm install --no-audit --no-fund',
                      }),
                    );
                  } else await run([stepOwner(siteRoot(domain))]);
                } else if (appFamily) {
                  const port = view.port;
                  if (port === null)
                    throw new AppError(409, 'port_taken', 'Tidak ada port kosong.');
                  const node = a.family === 'node-server' ? a.node : null;
                  const py = a.family === 'python' ? a.python : null;
                  const command = (node?.start ?? py?.start) || '';
                  const problem = commandProblem(command);
                  if (problem) throw new AppError(422, 'bad_command', problem);
                  const setup = appSetupCommands(a);
                  for (const cmd of setup) {
                    const pr = commandProblem(cmd);
                    if (pr) throw new AppError(422, 'bad_command', pr);
                  }
                  const runtime = node ? 'node' : 'python';
                  const root = domain ? appRoot(domain) : `/var/www/${s.name}`;
                  const keepGit = s.source.kind === 'git';
                  const taskId = randomUUID();
                  db.prepare(
                    'INSERT INTO vm_tasks (id, vm_id, kind, name, domain, runtime, workdir, command, install_cmd, port, git_url, git_branch, env_file, created_at, public_port) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                  ).run(
                    taskId,
                    vm.id,
                    'app',
                    s.name,
                    domain,
                    runtime,
                    root,
                    command,
                    serializeSetup(setup),
                    port,
                    s.source.kind === 'git' ? s.source.url : null,
                    s.source.kind === 'git' ? s.source.branch : null,
                    null,
                    Date.now(),
                    accessPort,
                  );
                  s.created = true;
                  s.result = {
                    kind: 'app',
                    id: taskId,
                    name: s.name,
                    domain,
                    port,
                    main: false,
                    accessPort,
                  };
                  log('\n== Menyiapkan aplikasi ==\n');
                  await run(
                    appSteps({
                      name: s.name,
                      domain,
                      root,
                      runtime,
                      command,
                      port,
                      sourceDir,
                      keepGit,
                      setup,
                      venv: !!py,
                      envContent,
                      shim: py?.shim ?? null,
                      publicPort: accessPort,
                    }),
                  );
                } else {
                  throw new AppError(
                    409,
                    'plan_blocked',
                    'Jenis proyek ini belum bisa di-deploy otomatis.',
                  );
                }
                await exec(vm, lease, ['rm', '-rf', '--', s.stage]).catch(() => undefined);
                log(
                  `\n[SELESAI] Deploy otomatis berhasil${domain ? `: ${domain}` : ''}.${
                    appFamily && !domain && accessPort === null
                      ? ' Aplikasi berjalan di 127.0.0.1 (tanpa domain).'
                      : ''
                  }${accessPort === null ? '' : ` Bisa dibuka lewat http://IP-VM:${accessPort}.`}${s.result?.warning ? ' Data awal belum terisi; lihat peringatan di atas.' : ''}\n`,
                );
              });
              s.status = 'done';
              s.error = null;
              audit.record({
                userId,
                vmId: vm.id,
                ip: req.ip,
                action: 'autodeploy.deploy',
                target: s.name,
                result: 'ok',
                meta: { family: a.family, framework: a.framework },
              });
            } catch (e) {
              audit.record({
                userId,
                vmId: vm.id,
                ip: req.ip,
                action: 'autodeploy.deploy',
                target: s.name,
                result: 'fail',
                meta: { family: a.family, framework: a.framework },
              });
              if (s.created) {
                // Sudah ada situs/proyek yang dibuat: percobaan ulang otomatis bisa bentrok, jadi sesi ditutup.
                s.status = 'failed';
                s.error = `${userMessage(e)} Situs/proyek sudah terdaftar; perbaiki lewat halaman Situs Web atau hapus lalu ulangi dari awal.`;
                await removeStage(vm, s.stage);
              } else {
                s.status = 'ready';
                s.error = userMessage(e);
              }
              throw e;
            }
          },
        );
      } catch (e) {
        s.status = previousStatus;
        throw e;
      }
      s.deployJobId = job.id;
      s.error = null;
      rec(req, vm, userId, 'start', s.name, 'ok', {
        family: a.family,
        framework: a.framework,
        domain: !!domain,
        installs: plan.installs.map((i) => (i.version ? `${i.item}:${i.version}` : i.item)),
        createDb: plan.chosen.createDb,
        mainSite: makeDefault,
        port: accessPort,
        env: b.env.length,
      });
      return { session: publicSession(s), job: toPublicJob(job, false) };
    },
  );

  app.post(
    '/api/vms/:vmId/autodeploy/:id/discard',
    { config: rateLimit(20), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const s = getSession(req, vm, userId);
      if (s.status === 'staging' || s.status === 'deploying')
        throw new AppError(
          409,
          'busy',
          'Proses sedang berjalan. Tunggu sampai selesai, lalu hapus sesi ini.',
        );
      sessions.delete(s.id);
      await removeStage(vm, s.stage);
      rec(req, vm, userId, 'discard', s.name);
      return { ok: true };
    },
  );

  registerUpdateRoutes(app, ctx, {
    sessions,
    maxBytes,
    access,
    canUse,
    rec,
    exec,
    getSession,
    publicSession,
    removeStage,
    beginUpload,
    beginGit,
    userMessage,
  });
}
