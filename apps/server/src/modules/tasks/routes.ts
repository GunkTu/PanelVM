import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actor, requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess, type VmRow } from '../../rbac/index.js';
import { execRemote, type ExecResult } from '../../ssh/exec.js';
import type { Lease } from '../../ssh/pool.js';
import { inDir } from '../../ssh/shell.js';
import { toPublicJob } from '../jobs/service.js';
import { runSteps, type Step } from '../software/install.js';
import { confEnabled, DOMAIN_RE } from '../sites/nginx.js';
import { privOpts, withVm } from '../vms/service.js';
import {
  appRoot,
  commandProblem,
  cronFile,
  envFileContent,
  envFileOk,
  MAX_ENV_VARS,
  parseSetup,
  serializeSetup,
  cronPath,
  expandCommand,
  NAME_RE,
  nextFreePort,
  PORT_MAX,
  PORT_MIN,
  appConfName,
  proxyConf,
  proxyConfPath,
  RUNTIME_BIN,
  RUNTIME_HINT,
  systemdUnit,
  unitName,
  unitPath,
  validSchedule,
  WORKDIR_RE,
  type Runtime,
  type TaskKind,
} from './spec.js';

const vmParams = z.object({ vmId: z.string().uuid() });
const taskParams = z.object({ vmId: z.string().uuid(), taskId: z.string().uuid() });

interface TaskRow {
  id: string;
  vm_id: string;
  kind: TaskKind;
  name: string;
  site_id: string | null;
  domain: string | null;
  runtime: Runtime | null;
  workdir: string;
  command: string;
  install_cmd: string | null;
  schedule: string | null;
  port: number | null;
  public_port: number | null;
  git_url: string | null;
  git_branch: string | null;
  env_file: string | null;
  created_at: number;
}

const name = z
  .string()
  .regex(NAME_RE, 'Nama 2-31 karakter: huruf kecil di awal, lalu huruf kecil, angka, atau -.');
const command = z.string().superRefine((v, ctx) => {
  const p = commandProblem(v);
  if (p) ctx.addIssue({ code: 'custom', message: p });
});
const workdir = z
  .string()
  .regex(WORKDIR_RE, 'Folder kerja harus di /var/www/... atau /srv/... (tanpa "..").');
const schedule = z
  .string()
  .refine(validSchedule, 'Jadwal tidak valid. Contoh: "*/5 * * * *" atau "@daily".');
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

const createBody = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    name,
    schedule,
    command,
    workdir: workdir.optional(),
    siteId: z.string().uuid().optional(),
  }),
  z.object({
    kind: z.literal('worker'),
    name,
    command,
    workdir: workdir.optional(),
    siteId: z.string().uuid().optional(),
  }),
  z.object({
    kind: z.literal('app'),
    name,
    /** Opsional: tanpa domain, aplikasi hanya mendengarkan di 127.0.0.1:<port> (mis. untuk Preview Web). */
    domain: z.string().regex(DOMAIN_RE, 'Domain tidak valid. Contoh: app.contoh.com').optional(),
    /** Folder proyek (bawaan /var/www/<domain> atau /var/www/<nama>). */
    path: workdir.optional(),
    runtime: z.enum(['node', 'python', 'other']),
    command,
    /** Perintah setup berurutan (pasang dependensi, build), dijalankan sebagai www-data di folder proyek. */
    setupCommands: z.array(command).max(6).optional(),
    installCommand: command.optional(),
    createVenv: z.boolean().default(false),
    envVars: z
      .array(z.object({ key: z.string().max(64), value: z.string().max(500) }))
      .max(MAX_ENV_VARS)
      .optional(),
    envFile: z
      .string()
      .refine(
        envFileOk,
        'Berkas environment: path relatif tanpa "..", mis. .env atau config/app.env',
      )
      .optional(),
    gitUrl: gitUrl.optional(),
    gitBranch: branch.default('main'),
    port: z.number().int().min(PORT_MIN).max(PORT_MAX).optional(),
  }),
]);

export function taskRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(db, user, vmId, 'sites'), userId: user.id };
  };
  const loadTask = (vm: VmRow, id: string): TaskRow => {
    const t = db.prepare('SELECT * FROM vm_tasks WHERE id = ? AND vm_id = ?').get(id, vm.id) as
      TaskRow | undefined;
    if (!t) throw notFound('Tugas');
    return t;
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
      action: `task.${action}`,
      target,
      result,
      meta,
    });
  const exec = (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    extra: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<ExecResult> => execRemote(lease.client, argv, { ...privOpts(vm), ...extra });
  const must = async (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    what: string,
    extra: { stdin?: string; timeoutMs?: number } = {},
  ) => {
    const r = await exec(vm, lease, argv, extra);
    if (r.code !== 0)
      throw new AppError(
        422,
        'remote_failed',
        `${what} gagal: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'tanpa pesan'}`,
      );
    return r;
  };
  const hasSystemd = async (vm: VmRow, lease: Lease) =>
    (await exec(vm, lease, ['test', '-d', '/run/systemd/system'])).code === 0;
  const requireSystemd = async (vm: VmRow, lease: Lease) => {
    if (!(await hasSystemd(vm, lease)))
      throw new AppError(
        409,
        'no_systemd',
        'VM ini tidak memakai systemd, jadi worker dan aplikasi tidak bisa dikelola dari panel. Gunakan terminal.',
      );
  };
  const unitOf = (t: TaskRow): string => unitName(t.kind as 'worker' | 'app', t.name);

  const toPublic = (t: TaskRow, state: string | null) => ({
    id: t.id,
    kind: t.kind,
    name: t.name,
    domain: t.domain,
    runtime: t.runtime,
    workdir: t.workdir,
    command: t.command,
    setup: parseSetup(t.install_cmd),
    envFile: t.env_file ?? '.env',
    schedule: t.schedule,
    port: t.port,
    publicPort: t.public_port,
    gitUrl: t.git_url,
    siteId: t.site_id,
    state: t.kind === 'cron' ? 'scheduled' : (state ?? 'unknown'),
    createdAt: t.created_at,
  });

  app.get(
    '/api/vms/:vmId/tasks',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      const rows = db
        .prepare('SELECT * FROM vm_tasks WHERE vm_id = ? ORDER BY kind, name')
        .all(vm.id) as TaskRow[];
      const units = rows.filter((r) => r.kind !== 'cron');
      const states = new Map<string, string>();
      if (units.length > 0) {
        const r = await withVm(ctx, vm, (lease) =>
          exec(vm, lease, ['systemctl', 'is-active', '--', ...units.map(unitOf)]),
        );
        const lines = r.stdout.split('\n').filter(Boolean);
        units.forEach((u, i) => states.set(u.id, lines[i] ?? 'unknown'));
      }
      return { items: rows.map((t) => toPublic(t, states.get(t.id) ?? null)) };
    },
  );

  /** Daftar situs (untuk preset Laravel di UI) ikut di sini agar halaman cukup satu permintaan. */
  app.get('/api/vms/:vmId/tasks/options', { onRequest: requireActive }, async (req) => {
    const { vm } = access(req);
    const sites = db
      .prepare(
        'SELECT id, domain, kind, php_version AS phpVersion, root_path AS rootPath FROM sites WHERE vm_id = ? ORDER BY domain',
      )
      .all(vm.id);
    const used = (
      db.prepare('SELECT port FROM vm_tasks WHERE vm_id = ? AND port IS NOT NULL').all(vm.id) as {
        port: number;
      }[]
    ).map((r) => r.port);
    return { sites, nextPort: nextFreePort(used) };
  });

  app.post(
    '/api/vms/:vmId/tasks',
    { config: rateLimit(10), onRequest: requireActive },
    async (req, reply) => {
      const { vm, userId } = access(req);
      const b = createBody.parse(req.body);
      if (
        db.prepare('SELECT 1 AS ok FROM vm_tasks WHERE vm_id = ? AND name = ?').get(vm.id, b.name)
      )
        throw new AppError(
          409,
          'task_exists',
          `Nama "${b.name}" sudah dipakai di VM ini. Pilih nama lain.`,
        );

      // Folder kerja: dari situs yang dipilih (harus milik VM ini) atau diisi langsung.
      let dir = '';
      let siteId: string | null = null;
      if (b.kind !== 'app') {
        if (b.siteId) {
          const s = db
            .prepare('SELECT id, root_path FROM sites WHERE id = ? AND vm_id = ?')
            .get(b.siteId, vm.id) as { id: string; root_path: string } | undefined;
          if (!s) throw notFound('Situs');
          siteId = s.id;
          dir = s.root_path;
        } else if (b.workdir) dir = b.workdir;
        else throw new AppError(400, 'workdir_required', 'Pilih situs atau isi folder kerja.');
        if (!WORKDIR_RE.test(dir))
          throw new AppError(
            400,
            'bad_workdir',
            'Folder kerja harus di /var/www/... atau /srv/....',
          );
      }

      if (b.kind === 'cron') {
        await withVm(ctx, vm, async (lease) => {
          if (
            (await exec(vm, lease, ['sh', '-c', 'command -v cron || command -v crond'])).code !== 0
          )
            throw new AppError(
              409,
              'no_cron',
              'Layanan cron belum terpasang di VM. Pasang "cron" lewat menu Aplikasi, lalu coba lagi.',
            );
          if ((await exec(vm, lease, ['test', '-d', dir])).code !== 0)
            throw new AppError(
              422,
              'workdir_missing',
              `Folder ${dir} tidak ada di VM. Periksa penulisannya.`,
            );
          await must(vm, lease, ['tee', '--', cronPath(b.name)], 'Menulis jadwal cron', {
            stdin: cronFile({
              name: b.name,
              schedule: b.schedule,
              workdir: dir,
              command: b.command,
            }),
          });
          await must(vm, lease, ['chmod', '644', '--', cronPath(b.name)], 'Mengatur izin cron');
          await exec(vm, lease, ['chown', 'root:root', '--', cronPath(b.name)]);
        });
        const id = randomUUID();
        db.prepare(
          'INSERT INTO vm_tasks (id, vm_id, kind, name, site_id, workdir, command, schedule, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(id, vm.id, 'cron', b.name, siteId, dir, b.command, b.schedule, Date.now());
        rec(req, vm, userId, 'create', b.name, 'ok', { kind: 'cron' });
        reply.code(201);
        return toPublic(loadTask(vm, id), null);
      }

      if (b.kind === 'worker') {
        await withVm(ctx, vm, async (lease) => {
          await requireSystemd(vm, lease);
          if ((await exec(vm, lease, ['test', '-d', dir])).code !== 0)
            throw new AppError(
              422,
              'workdir_missing',
              `Folder ${dir} tidak ada di VM. Periksa penulisannya.`,
            );
          await exec(vm, lease, [
            'sh',
            '-c',
            'mkdir -p "$1/.home" && chown www-data:www-data "$1/.home"',
            'sh',
            dir,
          ]);
          const u = unitName('worker', b.name);
          await must(vm, lease, ['tee', '--', unitPath('worker', b.name)], 'Menulis unit systemd', {
            stdin: systemdUnit({
              kind: 'worker',
              name: b.name,
              workdir: dir,
              command: b.command,
              port: null,
              withEnvFile: false,
            }),
          });
          await must(vm, lease, ['systemctl', 'daemon-reload'], 'Memuat ulang systemd');
          await must(vm, lease, ['systemctl', 'enable', '--now', '--', u], 'Menjalankan worker');
        });
        const id = randomUUID();
        db.prepare(
          'INSERT INTO vm_tasks (id, vm_id, kind, name, site_id, workdir, command, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(id, vm.id, 'worker', b.name, siteId, dir, b.command, Date.now());
        rec(req, vm, userId, 'create', b.name, 'ok', { kind: 'worker' });
        reply.code(201);
        return toPublic(loadTask(vm, id), 'active');
      }

      // --- aplikasi Node/Python: service systemd (+ reverse proxy Nginx bila ada domain), dikerjakan sebagai job ---
      const domain = b.domain ?? null;
      if (
        domain &&
        (db
          .prepare('SELECT 1 AS ok FROM sites WHERE vm_id = ? AND domain = ?')
          .get(vm.id, domain) ||
          db
            .prepare('SELECT 1 AS ok FROM vm_tasks WHERE vm_id = ? AND domain = ?')
            .get(vm.id, domain))
      )
        throw new AppError(
          409,
          'domain_taken',
          `Domain ${domain} sudah dipakai oleh situs atau aplikasi lain di VM ini.`,
        );
      const root = b.path ?? (domain ? appRoot(domain) : `/var/www/${b.name}`);
      if (
        db
          .prepare('SELECT 1 AS ok FROM vm_tasks WHERE vm_id = ? AND workdir = ?')
          .get(vm.id, root) ||
        db.prepare('SELECT 1 AS ok FROM sites WHERE vm_id = ? AND root_path = ?').get(vm.id, root)
      )
        throw new AppError(
          409,
          'path_taken',
          `Folder ${root} sudah dipakai situs atau aplikasi lain. Pilih folder proyek yang berbeda.`,
        );
      const used = (
        db.prepare('SELECT port FROM vm_tasks WHERE vm_id = ? AND port IS NOT NULL').all(vm.id) as {
          port: number;
        }[]
      ).map((r) => r.port);
      const port = b.port ?? nextFreePort(used);
      if (port === null || used.includes(port))
        throw new AppError(
          409,
          'port_taken',
          `Port ${port ?? ''} sudah dipakai aplikasi lain. Pilih port lain di rentang ${PORT_MIN}-${PORT_MAX}.`,
        );
      const setup = [...(b.setupCommands ?? []), ...(b.installCommand ? [b.installCommand] : [])];
      const envFile = b.envFile ?? '.env';
      const envContent = (() => {
        try {
          return envFileContent(b.envVars ?? []);
        } catch (e) {
          throw new AppError(400, 'bad_env', (e as Error).message);
        }
      })();

      await withVm(ctx, vm, async (lease) => {
        await requireSystemd(vm, lease);
        if (domain) {
          if ((await exec(vm, lease, ['sh', '-c', 'command -v nginx'])).code !== 0)
            throw new AppError(
              409,
              'need_nginx',
              'Domain di aplikasi memakai Nginx sebagai reverse proxy, tetapi Nginx belum terpasang di VM. Pasang Nginx lewat menu Aplikasi (Apache belum didukung untuk fitur ini), atau kosongkan domain.',
            );
          if ((await exec(vm, lease, ['test', '-e', proxyConfPath(domain)])).code === 0)
            throw new AppError(
              409,
              'conf_exists',
              `Sudah ada konfigurasi Nginx untuk ${domain} di VM (bukan dari panel). Hapus atau ganti nama dulu lewat File Manager.`,
            );
        }
        const bin = RUNTIME_BIN[b.runtime];
        if (bin && (await exec(vm, lease, ['sh', '-c', 'command -v "$1"', 'sh', bin])).code !== 0)
          throw new AppError(409, 'runtime_missing', RUNTIME_HINT[b.runtime]);
        if (b.createVenv && b.runtime === 'python') {
          // Modul venv di Debian/Ubuntu ada di paket python3-venv (item "Python 3" di menu Aplikasi).
          if ((await exec(vm, lease, ['python3', '-c', 'import venv, ensurepip'])).code !== 0)
            throw new AppError(
              409,
              'venv_missing',
              'Modul virtualenv belum tersedia di VM. Pasang "Python 3 (venv + pip)" lewat menu Aplikasi, lalu coba lagi.',
            );
        }
        if (b.gitUrl && (await exec(vm, lease, ['sh', '-c', 'command -v git'])).code !== 0)
          throw new AppError(
            409,
            'git_missing',
            'Git belum terpasang di VM. Pasang "Alat dasar" lewat menu Aplikasi.',
          );
        if (b.gitUrl && (await exec(vm, lease, ['test', '-e', root])).code === 0)
          throw new AppError(
            409,
            'path_exists',
            `Folder ${root} sudah ada di VM, padahal clone Git butuh folder kosong/baru. Pilih folder lain atau hapus dulu lewat File Manager.`,
          );
      });

      const id = randomUUID();
      db.prepare(
        'INSERT INTO vm_tasks (id, vm_id, kind, name, domain, runtime, workdir, command, install_cmd, port, git_url, git_branch, env_file, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        vm.id,
        'app',
        b.name,
        domain,
        b.runtime,
        root,
        b.command,
        serializeSetup(setup),
        port,
        b.gitUrl ?? null,
        b.gitUrl ? b.gitBranch : null,
        envFile === '.env' ? null : envFile,
        Date.now(),
      );
      const steps = createAppSteps({
        name: b.name,
        domain,
        root,
        runtime: b.runtime,
        command: b.command,
        setup,
        createVenv: b.createVenv && b.runtime === 'python',
        envFile,
        envContent,
        port,
        gitUrl: b.gitUrl ?? null,
        gitBranch: b.gitBranch,
      });
      const job = ctx.jobs.start(
        {
          vmId: vm.id,
          userId,
          ip: req.ip,
          kind: 'deploy',
          title: `Buat proyek ${b.name}${domain ? ` (${domain})` : ''}`,
          vmName: vm.name,
        },
        (log, ctl) =>
          withVm(ctx, vm, (lease) => runSteps(lease.client, privOpts(vm), steps, log, ctl)),
      );
      rec(req, vm, userId, 'create', b.name, 'ok', {
        kind: 'app',
        runtime: b.runtime,
        port,
        domain: !!domain,
        env: (b.envVars ?? []).length,
      });
      reply.code(202);
      return { task: toPublic(loadTask(vm, id), null), job: toPublicJob(job, false) };
    },
  );

  /**
   * Langkah membuat proyek: folder/clone, venv, berkas environment, perintah setup (dependensi/build), service
   * systemd, lalu (bila ada domain) Nginx terakhir agar rollback mudah. Semua perintah berupa argv tetap.
   */
  function createAppSteps(a: {
    name: string;
    domain: string | null;
    root: string;
    runtime: Runtime;
    command: string;
    setup: string[];
    createVenv: boolean;
    envFile: string;
    envContent: string;
    port: number;
    gitUrl: string | null;
    gitBranch: string;
  }): Step[] {
    const steps: Step[] = [];
    if (a.gitUrl)
      steps.push({
        title: `Clone ${a.gitUrl} (branch ${a.gitBranch})`,
        argv: ['git', 'clone', '--depth', '1', '--branch', a.gitBranch, '--', a.gitUrl, a.root],
        env: { GIT_TERMINAL_PROMPT: '0' },
        timeoutMs: 10 * 60_000,
      });
    else steps.push({ title: 'Siapkan folder proyek', argv: ['mkdir', '-p', '--', a.root] });
    steps.push(
      { title: 'Siapkan folder home proyek', argv: ['mkdir', '-p', '--', `${a.root}/.home`] },
      {
        title: 'Atur pemilik file ke www-data',
        argv: ['chown', '-R', 'www-data:www-data', '--', a.root],
        timeoutMs: 5 * 60_000,
      },
    );
    if (a.createVenv)
      steps.push(
        runAsWww(a.root, `Buat virtualenv Python di ${a.root}/venv`, [
          'python3',
          '-m',
          'venv',
          'venv',
        ]),
      );
    if (a.envContent) {
      const path = `${a.root}/${a.envFile}`;
      steps.push(
        {
          title: `Tulis variabel lingkungan ke ${a.envFile}`,
          argv: ['tee', '--', path],
          stdin: a.envContent,
          hideCommand: true,
        },
        {
          title: 'Batasi izin berkas environment',
          argv: ['chown', 'www-data:www-data', '--', path],
        },
        { title: 'Izin 600 untuk berkas environment', argv: ['chmod', '600', '--', path] },
      );
    }
    for (const cmd of a.setup) steps.push(installStep(a.root, cmd));
    steps.push(
      {
        title: 'Tulis unit systemd',
        argv: ['tee', '--', unitPath('app', a.name)],
        stdin: systemdUnit({
          kind: 'app',
          name: a.name,
          workdir: a.root,
          command: a.command,
          port: a.port,
          withEnvFile: true,
          envFile: a.envFile,
          nodeEnv: a.runtime === 'node',
        }),
        hideCommand: true,
      },
      { title: 'Muat ulang systemd', argv: ['systemctl', 'daemon-reload'] },
      {
        title: 'Jalankan aplikasi',
        argv: ['systemctl', 'enable', '--now', '--', unitName('app', a.name)],
      },
    );
    if (a.domain)
      steps.push(
        {
          title: 'Tulis konfigurasi Nginx (reverse proxy)',
          argv: ['tee', '--', proxyConfPath(a.domain)],
          stdin: proxyConf(a.domain, a.port),
          hideCommand: true,
        },
        {
          title: 'Aktifkan situs',
          argv: ['ln', '-sf', proxyConfPath(a.domain), confEnabled(a.domain)],
        },
        {
          title: 'Uji konfigurasi Nginx',
          argv: [
            'sh',
            '-c',
            'nginx -t || { rm -f "$1" "$2"; exit 1; }',
            'sh',
            confEnabled(a.domain),
            proxyConfPath(a.domain),
          ],
        },
        {
          title: 'Muat ulang Nginx',
          argv: ['sh', '-c', 'systemctl reload nginx 2>/dev/null || nginx -s reload'],
        },
      );
    return steps;
  }

  /** Jalankan argv sebagai www-data di folder proyek (HOME di dalam folder proyek). */
  function runAsWww(root: string, title: string, argv: string[], timeoutMs = 20 * 60_000): Step {
    return {
      title,
      argv: inDir(root, [
        'runuser',
        '-u',
        'www-data',
        '--',
        'env',
        `HOME=${root}/.home`,
        'PATH=/usr/local/bin:/usr/bin:/bin',
        ...argv,
      ]),
      timeoutMs,
    };
  }

  /** Perintah setup (pasang dependensi, build): sebagai www-data di folder proyek. */
  function installStep(root: string, cmd: string): Step {
    return runAsWww(root, `Jalankan: ${cmd}`, expandCommand(cmd, null).split(' '));
  }

  const actionBody = z.object({ action: z.enum(['start', 'stop', 'restart']) });

  app.post(
    '/api/vms/:vmId/tasks/:taskId/action',
    { config: rateLimit(20), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const t = loadTask(vm, taskParams.parse(req.params).taskId);
      if (t.kind === 'cron')
        throw new AppError(
          400,
          'cron_no_action',
          'Jadwal cron tidak bisa dijalankan atau dihentikan; hapus jadwalnya bila tidak diperlukan.',
        );
      const { action } = actionBody.parse(req.body);
      await withVm(ctx, vm, async (lease) => {
        await requireSystemd(vm, lease);
        await must(vm, lease, ['systemctl', action, '--', unitOf(t)], `Perintah ${action}`);
      });
      rec(req, vm, userId, action, t.name, 'ok', { kind: t.kind });
      return { ok: true };
    },
  );

  app.get(
    '/api/vms/:vmId/tasks/:taskId/logs',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      const t = loadTask(vm, taskParams.parse(req.params).taskId);
      if (t.kind === 'cron')
        throw new AppError(
          400,
          'cron_no_logs',
          'Jadwal cron tidak menyimpan log (keluarannya dibuang). Jalankan perintahnya dari terminal untuk melihat hasilnya.',
        );
      const { lines } = z
        .object({ lines: z.coerce.number().int().min(10).max(500).default(200) })
        .parse(req.query);
      const r = await withVm(ctx, vm, (lease) =>
        exec(vm, lease, [
          'journalctl',
          '-u',
          unitOf(t),
          '-n',
          String(lines),
          '--no-pager',
          '-o',
          'short-iso',
        ]),
      );
      return { log: r.stdout.slice(-128 * 1024), code: r.code };
    },
  );

  /** Pasang ulang aplikasi: git pull (bila dari Git), install dependensi, restart. */
  app.post(
    '/api/vms/:vmId/tasks/:taskId/redeploy',
    { config: rateLimit(5), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const t = loadTask(vm, taskParams.parse(req.params).taskId);
      if (t.kind !== 'app')
        throw new AppError(400, 'not_app', 'Hanya aplikasi Node/Python yang bisa dipasang ulang.');
      const steps: Step[] = [];
      if (t.git_url)
        steps.push({
          title: 'Ambil pembaruan dari Git',
          argv: inDir(t.workdir, [
            'runuser',
            '-u',
            'www-data',
            '--',
            'env',
            `HOME=${t.workdir}/.home`,
            'GIT_TERMINAL_PROMPT=0',
            'git',
            'pull',
            '--ff-only',
          ]),
          timeoutMs: 10 * 60_000,
        });
      // Source bisa sudah diganti paket jadi tanpa script build (lewat Perbarui atau git pull).
      for (const cmd of parseSetup(t.install_cmd))
        steps.push(
          installStep(t.workdir, cmd === 'npm run build' ? 'npm run build --if-present' : cmd),
        );
      steps.push({
        title: 'Mulai ulang aplikasi',
        argv: ['systemctl', 'restart', '--', unitOf(t)],
      });
      const job = ctx.jobs.start(
        {
          vmId: vm.id,
          userId,
          ip: req.ip,
          kind: 'deploy',
          title: `Pasang ulang ${t.name}`,
          vmName: vm.name,
        },
        (log, ctl) =>
          withVm(ctx, vm, (lease) => runSteps(lease.client, privOpts(vm), steps, log, ctl)),
      );
      rec(req, vm, userId, 'redeploy', t.name, 'ok');
      return toPublicJob(job, false);
    },
  );

  app.post(
    '/api/vms/:vmId/tasks/:taskId/delete',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const t = loadTask(vm, taskParams.parse(req.params).taskId);
      const b = z
        .object({ confirm: z.string(), deleteFiles: z.boolean().default(false) })
        .parse(req.body);
      if (b.confirm !== t.name)
        throw new AppError(
          400,
          'confirm_mismatch',
          'Konfirmasi tidak cocok. Ketik nama persis untuk menghapus.',
        );
      await withVm(ctx, vm, async (lease) => {
        if (t.kind === 'cron') {
          await must(vm, lease, ['rm', '-f', '--', cronPath(t.name)], 'Menghapus jadwal cron');
          return;
        }
        const u = unitOf(t);
        await exec(vm, lease, ['systemctl', 'disable', '--now', '--', u]);
        await must(
          vm,
          lease,
          ['rm', '-f', '--', unitPath(t.kind as 'worker' | 'app', t.name)],
          'Menghapus unit systemd',
        );
        await exec(vm, lease, ['systemctl', 'daemon-reload']);
        if (t.kind === 'app') {
          if ((t.domain && DOMAIN_RE.test(t.domain)) || (!t.domain && t.public_port !== null)) {
            const conf = appConfName(t.name, t.domain);
            await exec(vm, lease, ['rm', '-f', '--', confEnabled(conf), proxyConfPath(conf)]);
            if ((await exec(vm, lease, ['nginx', '-t'])).code === 0)
              await exec(vm, lease, [
                'sh',
                '-c',
                'systemctl reload nginx 2>/dev/null || nginx -s reload',
              ]);
          }
          // Hanya folder yang lolos aturan folder kerja (/var/www atau /srv, minimal satu subfolder).
          if (b.deleteFiles && WORKDIR_RE.test(t.workdir))
            await must(vm, lease, ['rm', '-rf', '--', t.workdir], 'Menghapus file proyek', {
              timeoutMs: 5 * 60_000,
            });
        }
      });
      db.prepare('DELETE FROM vm_tasks WHERE id = ?').run(t.id);
      rec(req, vm, userId, 'delete', t.name, 'ok', { kind: t.kind, deleteFiles: b.deleteFiles });
      return { ok: true };
    },
  );

  /**
   * Baca folder proyek di VM (hanya membaca): jenis proyek, package manager Node, daftar script package.json,
   * dan petunjuk Python (requirements, venv, berkas entri). Dipakai form "Tambah proyek" agar isiannya otomatis.
   */
  app.post(
    '/api/vms/:vmId/tasks/inspect',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      const { path } = z.object({ path: workdir }).parse(req.body);
      const r = await withVm(ctx, vm, (lease) =>
        exec(vm, lease, ['sh', '-c', INSPECT_SCRIPT, 'sh', path], { timeoutMs: 15_000 }),
      );
      return { path, ...parseInspect(r.stdout) };
    },
  );
}

/** Skrip statis (argumen: folder). Mencetak penanda yang diurai parseInspect; tidak mengubah apa pun. */
const INSPECT_SCRIPT = `cd "$1" 2>/dev/null || { echo "##nodir"; exit 0; }
echo "##dir"
if [ -f package.json ]; then echo "##pkg"; head -c 65536 package.json; echo; echo "##endpkg"; fi
for f in package-lock.json yarn.lock pnpm-lock.yaml; do [ -f "$f" ] && echo "lock=$f"; done
for f in requirements.txt pyproject.toml Pipfile manage.py app.py main.py wsgi.py asgi.py server.js index.js; do [ -f "$f" ] && echo "file=$f"; done
for f in */wsgi.py */asgi.py; do [ -f "$f" ] && echo "wsgi=$f"; done
for d in venv .venv node_modules; do [ -d "$d" ] && echo "dir=$d"; done
if [ -f requirements.txt ]; then echo "##req"; head -c 4096 requirements.txt; echo; echo "##endreq"; fi
`;

const NODE_FRAMEWORKS: [string, string][] = [
  ['next', 'Next.js'],
  ['nuxt', 'Nuxt'],
  ['@nestjs/core', 'NestJS'],
  ['@remix-run/node', 'Remix'],
  ['astro', 'Astro'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['koa', 'Koa'],
  ['vite', 'Vite'],
  ['react-scripts', 'Create React App'],
  ['react', 'React'],
  ['vue', 'Vue.js'],
];
const PY_FRAMEWORKS = ['django', 'flask', 'fastapi', 'gunicorn', 'uvicorn', 'streamlit'];

export function parseInspect(out: string) {
  if (out.includes('##nodir')) return { exists: false as const };
  const files = new Set<string>();
  const locks = new Set<string>();
  const dirs = new Set<string>();
  const wsgi: string[] = [];
  let pkgText = '';
  let reqText = '';
  let section: 'pkg' | 'req' | null = null;
  for (const line of out.split('\n')) {
    if (line === '##pkg') section = 'pkg';
    else if (line === '##req') section = 'req';
    else if (line === '##endpkg' || line === '##endreq') section = null;
    else if (section === 'pkg') pkgText += `${line}\n`;
    else if (section === 'req') reqText += `${line}\n`;
    else if (line.startsWith('lock=')) locks.add(line.slice(5));
    else if (line.startsWith('file=')) files.add(line.slice(5));
    else if (line.startsWith('dir=')) dirs.add(line.slice(4));
    else if (line.startsWith('wsgi=')) wsgi.push(line.slice(5));
  }

  let node: {
    name: string | null;
    scripts: Record<string, string>;
    packageManager: 'npm' | 'yarn' | 'pnpm';
    frameworks: string[];
    suggestedScript: string | null;
    needsBuild: boolean;
  } | null = null;
  if (pkgText.trim()) {
    try {
      const j = JSON.parse(pkgText) as {
        name?: unknown;
        scripts?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
        packageManager?: unknown;
      };
      const scripts: Record<string, string> = {};
      for (const [k, v] of Object.entries(j.scripts ?? {}))
        if (typeof v === 'string' && /^[A-Za-z0-9:_.-]{1,40}$/.test(k))
          scripts[k] = v.slice(0, 200);
      const deps = { ...(j.dependencies ?? {}), ...(j.devDependencies ?? {}) };
      const frameworks = NODE_FRAMEWORKS.filter(([d]) => d in deps).map(([, label]) => label);
      const declared = typeof j.packageManager === 'string' ? j.packageManager.split('@')[0] : '';
      const packageManager: 'npm' | 'yarn' | 'pnpm' =
        locks.has('pnpm-lock.yaml') || declared === 'pnpm'
          ? 'pnpm'
          : locks.has('yarn.lock') || declared === 'yarn'
            ? 'yarn'
            : 'npm';
      const suggestedScript =
        ['start', 'serve', 'prod', 'preview'].find((s) => s in scripts) ?? null;
      node = {
        name: typeof j.name === 'string' ? j.name.slice(0, 80) : null,
        scripts,
        packageManager,
        frameworks,
        suggestedScript,
        needsBuild:
          'build' in scripts &&
          frameworks.some((f) => ['Next.js', 'Nuxt', 'NestJS', 'Remix', 'Astro'].includes(f)),
      };
    } catch {
      node = null;
    }
  }

  const req = reqText.toLowerCase();
  const python = {
    requirements: files.has('requirements.txt'),
    pyproject: files.has('pyproject.toml'),
    venv: dirs.has('venv') ? 'venv' : dirs.has('.venv') ? '.venv' : null,
    /** Modul gunicorn hasil tebakan dari <paket>/wsgi.py, mis. config.wsgi:application (Django). */
    wsgiModule: (() => {
      const m = wsgi
        .map((p) => /^([A-Za-z_][A-Za-z0-9_]*)\/wsgi\.py$/.exec(p)?.[1])
        .find((x): x is string => !!x);
      return m ? `${m}.wsgi:application` : null;
    })(),
    hasManage: files.has('manage.py'),
    entries: ['manage.py', 'main.py', 'app.py', 'wsgi.py', 'asgi.py'].filter((f) => files.has(f)),
    frameworks: PY_FRAMEWORKS.filter((f) => new RegExp(`^${f}(?![a-z0-9_-])`, 'm').test(req)),
  };
  return {
    exists: true as const,
    node,
    python,
    hasNodeModules: dirs.has('node_modules'),
    hasLockfile: locks.size > 0,
    kind: node
      ? 'node'
      : python.requirements || python.pyproject || python.entries.length
        ? 'python'
        : 'unknown',
  };
}
