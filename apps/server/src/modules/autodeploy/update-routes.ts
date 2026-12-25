/**
 * Rute "Perbarui proyek": proyek yang sudah di-deploy (situs atau aplikasi Node/Python) diperbarui dari arsip baru
 * atau repositori Git, tanpa mengatur ulang domain, web server, port, dan data aplikasi.
 *
 * Memakai sesi yang sama dengan Deploy Otomatis (staging + analisis); bedanya sesi pembaruan membawa `target`
 * (proyek yang diperbarui) dan hanya bisa diproses oleh rute di berkas ini. Semua rute lewat `assertVmAccess`, proyek
 * selalu dimuat dari DB dengan `vm_id` VM yang diakses (tidak ada id proyek dari VM lain yang bisa dicapai), dan
 * kredensial/isi variabel lingkungan tidak pernah dikirim ke browser maupun dicatat.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import type { VmRow } from '../../rbac/index.js';
import { toPublicJob } from '../jobs/service.js';
import { runSteps, type Step } from '../software/install.js';
import { defaultDocRootRel, DOMAIN_RE, siteRoot, type SiteKind } from '../sites/nginx.js';
import { envFileOk, NAME_RE, parseSetup, unitName, unitPath, WORKDIR_RE } from '../tasks/spec.js';
import { privOpts, withVm } from '../vms/service.js';
import { collectVmState, installSteps, type VmState } from './plan.js';
import type { Session, SessionKit, SessionTarget } from './routes.js';
import { appUpdateSteps, siteUpdateSteps, type UpdateSteps } from './update-steps.js';
import {
  ENV_DIFF_SCRIPT,
  FAMILY_LABEL,
  KEEP_MAX,
  KEEP_SUGGEST_SCRIPT,
  normalizeKeepList,
  parseEnvDiff,
  parseKeepJson,
  parseKeepSuggestions,
  parseProjectRef,
  planUpdate,
  PROJECT_REF_RE,
  projectRef,
  protectedForUser,
  serializeKeep,
  type ProjectFamily,
  type UpdatePlan,
  type UpdateProject,
} from './update.js';

interface SiteRow {
  id: string;
  vm_id: string;
  domain: string;
  kind: SiteKind;
  php_version: string | null;
  web_server: 'nginx' | 'apache';
  doc_root: string | null;
  is_default: number;
  listen_port: number | null;
  created_at: number;
  git_url: string | null;
  git_branch: string | null;
  keep_paths: string | null;
  updated_at: number | null;
}

interface TaskRow {
  id: string;
  vm_id: string;
  kind: string;
  name: string;
  domain: string | null;
  runtime: string;
  public_port: number | null;
  workdir: string;
  command: string;
  install_cmd: string | null;
  git_url: string | null;
  git_branch: string | null;
  env_file: string | null;
  keep_paths: string | null;
  created_at: number;
  updated_at: number | null;
}

const refParams = z.object({
  vmId: z.string().uuid(),
  ref: z.string().regex(PROJECT_REF_RE, 'Proyek tidak valid.'),
});

const gitUrl = z
  .string()
  .trim()
  .max(300)
  .regex(
    /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~/-]+$/i,
    'URL harus https:// tanpa kredensial, contoh https://github.com/user/repo.git',
  );
const branchName = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'Nama branch tidak valid.');

const uploadQuery = z.object({ filename: z.string().min(1).max(255) });
const gitBody = z.object({ url: gitUrl.optional(), branch: branchName.optional() });
const updateBody = z.object({
  migrate: z.boolean().optional(),
  optimize: z.boolean().optional(),
  buildFrontend: z.boolean().optional(),
  /** Jalur yang dilindungi (relatif). Tidak dikirim = pakai yang tersimpan + saran panel. */
  keep: z
    .array(z.string().max(300))
    .max(KEEP_MAX + 20)
    .optional(),
});

const uniq = (xs: string[]): string[] => [...new Set(xs)];

export function registerUpdateRoutes(app: FastifyInstance, ctx: Ctx, kit: SessionKit): void {
  const { db, audit } = ctx;
  const { access, exec, getSession } = kit;

  // --- Memuat proyek (selalu dibatasi ke VM yang sedang diakses) ------------------------------------------------

  const siteProject = (row: SiteRow): UpdateProject | null => {
    if (!DOMAIN_RE.test(row.domain)) return null;
    const family: ProjectFamily =
      row.kind === 'laravel' ? 'laravel' : row.kind === 'php' ? 'php' : 'static';
    const root = siteRoot(row.domain);
    return {
      kind: 'site',
      id: row.id,
      ref: projectRef('site', row.id),
      family,
      name: row.domain,
      domain: row.domain,
      root,
      phpVersion: row.php_version,
      webServer: row.web_server,
      docRootRel: row.doc_root ?? defaultDocRootRel(row.kind),
      command: null,
      setup: [],
      unit: null,
      gitUrl: row.git_url,
      gitBranch: row.git_branch,
      keep: parseKeepJson(row.keep_paths),
      envPath: row.kind === 'laravel' ? `${root}/.env` : null,
    };
  };

  const appProject = (row: TaskRow): UpdateProject | null => {
    if (row.kind !== 'app' || (row.runtime !== 'node' && row.runtime !== 'python')) return null;
    if (!NAME_RE.test(row.name) || !WORKDIR_RE.test(row.workdir)) return null;
    const envFile = row.env_file ?? '.env';
    return {
      kind: 'app',
      id: row.id,
      ref: projectRef('app', row.id),
      family: row.runtime === 'python' ? 'python' : 'node',
      name: row.name,
      domain: row.domain,
      root: row.workdir,
      phpVersion: null,
      webServer: row.domain ? 'nginx' : null,
      docRootRel: null,
      command: row.command,
      setup: parseSetup(row.install_cmd),
      unit: unitName('app', row.name),
      gitUrl: row.git_url,
      gitBranch: row.git_branch,
      keep: parseKeepJson(row.keep_paths),
      envPath: envFileOk(envFile) ? `${row.workdir}/${envFile}` : null,
    };
  };

  /** Port akses tambahan yang tercatat; pembaruan tidak mengubahnya. */
  const accessPortOf = (kind: 'site' | 'app', id: string): number | null => {
    const sql =
      kind === 'site'
        ? 'SELECT listen_port AS p FROM sites WHERE id = ?'
        : 'SELECT public_port AS p FROM vm_tasks WHERE id = ?';
    return (db.prepare(sql).get(id) as { p: number | null } | undefined)?.p ?? null;
  };

  const loadProject = (vm: VmRow, ref: string): UpdateProject => {
    const parsed = parseProjectRef(ref);
    if (!parsed) throw notFound('Proyek');
    const p =
      parsed.kind === 'site'
        ? (() => {
            const row = db
              .prepare('SELECT * FROM sites WHERE id = ? AND vm_id = ?')
              .get(parsed.id, vm.id) as SiteRow | undefined;
            return row ? siteProject(row) : null;
          })()
        : (() => {
            const row = db
              .prepare("SELECT * FROM vm_tasks WHERE id = ? AND vm_id = ? AND kind = 'app'")
              .get(parsed.id, vm.id) as TaskRow | undefined;
            return row ? appProject(row) : null;
          })();
    if (!p) throw notFound('Proyek');
    return p;
  };

  const publicProject = (
    p: UpdateProject,
    row: {
      isDefault: boolean;
      accessPort: number | null;
      createdAt: number;
      updatedAt: number | null;
    },
  ) => ({
    ref: p.ref,
    kind: p.kind,
    family: p.family,
    label: FAMILY_LABEL[p.family],
    name: p.name,
    domain: p.domain,
    path: p.root,
    envPath: p.envPath,
    phpVersion: p.phpVersion,
    git: p.gitUrl ? { url: p.gitUrl, branch: p.gitBranch ?? 'main' } : null,
    keep: p.keep,
    main: row.isDefault,
    accessPort: row.accessPort,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const targetOf = (p: UpdateProject): SessionTarget => ({
    ref: p.ref,
    kind: p.kind,
    id: p.id,
    name: p.name,
    label: FAMILY_LABEL[p.family],
    path: p.root,
    envPath: p.envPath,
  });

  app.get('/api/vms/:vmId/autodeploy/projects', { onRequest: requireActive }, async (req) => {
    const { vm } = access(req);
    const sites = (
      db.prepare('SELECT * FROM sites WHERE vm_id = ? ORDER BY domain').all(vm.id) as SiteRow[]
    ).flatMap((row) => {
      const p = siteProject(row);
      return p
        ? [
            publicProject(p, {
              isDefault: row.is_default === 1,
              accessPort: row.listen_port,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            }),
          ]
        : [];
    });
    const apps = (
      db
        .prepare("SELECT * FROM vm_tasks WHERE vm_id = ? AND kind = 'app' ORDER BY name")
        .all(vm.id) as TaskRow[]
    ).flatMap((row) => {
      const p = appProject(row);
      return p
        ? [
            publicProject(p, {
              isDefault: false,
              accessPort: row.public_port,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            }),
          ]
        : [];
    });
    return { items: [...sites, ...apps] };
  });

  // --- Mulai pembaruan: unggah arsip baru atau tarik dari Git --------------------------------------------------

  app.post(
    '/api/vms/:vmId/autodeploy/projects/:ref/upload',
    { config: rateLimit(10), onRequest: requireActive, bodyLimit: kit.maxBytes },
    async (req) => {
      const { vm, userId } = access(req);
      const project = loadProject(vm, refParams.parse(req.params).ref);
      const q = uploadQuery.parse(req.query);
      return kit.beginUpload(req, vm, userId, project.name, q.filename, targetOf(project));
    },
  );

  app.post(
    '/api/vms/:vmId/autodeploy/projects/:ref/git',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const project = loadProject(vm, refParams.parse(req.params).ref);
      const b = gitBody.parse(req.body ?? {});
      const url = b.url ?? project.gitUrl;
      if (!url)
        throw new AppError(
          400,
          'git_url_required',
          'Isi URL repositori Git untuk pembaruan ini (proyek ini belum pernah diperbarui dari Git).',
        );
      // Nilai tersimpan di DB tidak dipercaya begitu saja: diperiksa dengan aturan yang sama seperti kiriman pengguna.
      const checkedUrl = gitUrl.safeParse(url);
      const checkedBranch = branchName.safeParse(b.branch ?? project.gitBranch ?? 'main');
      if (!checkedUrl.success || !checkedBranch.success)
        throw new AppError(
          400,
          'git_url_invalid',
          'Sumber Git yang tersimpan untuk proyek ini tidak memenuhi syarat (harus https:// tanpa kredensial dan nama branch yang valid). Isi URL repositori dan branch secara manual.',
        );
      return kit.beginGit(
        req,
        vm,
        userId,
        project.name,
        checkedUrl.data,
        checkedBranch.data,
        targetOf(project),
      );
    },
  );

  // --- Rencana -------------------------------------------------------------------------------------------------

  /** Sesi pembaruan yang valid: milik pengguna ini, punya target, dan proyeknya masih ada di VM ini. */
  const updateSession = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
  ): { s: Session; project: UpdateProject } => {
    const s = getSession(req, vm, userId);
    if (!s.target)
      throw new AppError(
        409,
        'wrong_flow',
        'Sesi ini adalah deploy baru, bukan pembaruan. Gunakan tombol "Deploy sekarang" di halaman tinjauannya.',
      );
    const project = loadProject(vm, s.target.ref);
    return { s, project };
  };

  interface UpdateView {
    plan: UpdatePlan;
    state: VmState;
    blockers: string[];
    keep: { saved: string[]; suggested: string[]; chosen: string[]; protected: string[] };
    envMissing: string[];
  }

  async function computeUpdate(
    req: FastifyRequest,
    vm: VmRow,
    s: Session,
    project: UpdateProject,
    body: z.infer<typeof updateBody>,
  ): Promise<UpdateView> {
    const a = s.analysis;
    const sourceDir = s.sourceDir;
    if (!a || !sourceDir) throw new AppError(409, 'not_ready', 'Analisis source belum selesai.');
    const probe = await withVm(ctx, vm, async (lease) => {
      const state = await collectVmState(lease.client, privOpts(vm));
      const rootOk = (await exec(vm, lease, ['test', '-d', project.root])).code === 0;
      const unitOk =
        project.kind !== 'app' ||
        (project.unit !== null &&
          (await exec(vm, lease, ['test', '-f', unitPath('app', project.name)])).code === 0);
      const sug = await exec(
        vm,
        lease,
        ['sh', '-c', KEEP_SUGGEST_SCRIPT, 'sh', project.root, sourceDir],
        { timeoutMs: 30_000 },
      ).catch(() => null);
      const envDiff = project.envPath
        ? await exec(
            vm,
            lease,
            ['sh', '-c', ENV_DIFF_SCRIPT, 'sh', `${sourceDir}/.env.example`, project.envPath],
            { timeoutMs: 15_000 },
          ).catch(() => null)
        : null;
      return {
        state,
        rootOk,
        unitOk,
        suggested: sug && sug.code === 0 ? parseKeepSuggestions(sug.stdout) : [],
        envMissing: envDiff && envDiff.code === 0 ? parseEnvDiff(envDiff.stdout) : [],
      };
    });

    const norm = normalizeKeepList(body.keep ?? uniq([...project.keep, ...probe.suggested]));
    const keepChosen = norm.keep.slice(0, KEEP_MAX);
    const plan = planUpdate(
      project,
      a,
      probe.state,
      {
        ...(body.migrate !== undefined ? { migrate: body.migrate } : {}),
        ...(body.optimize !== undefined ? { optimize: body.optimize } : {}),
        ...(body.buildFrontend !== undefined ? { buildFrontend: body.buildFrontend } : {}),
      },
      kit.canUse(req, vm, 'software'),
      keepChosen.length,
    );
    const blockers = [...plan.blockers];
    if (norm.invalid.length)
      blockers.push(
        `Jalur yang dilindungi tidak valid: ${norm.invalid.join(', ')}. Pakai jalur relatif terhadap folder proyek tanpa spasi atau karakter khusus, mis. includes/koneksi.php.`,
      );
    if (norm.keep.length > KEEP_MAX)
      blockers.push(`Terlalu banyak berkas yang dilindungi (maksimal ${KEEP_MAX}).`);
    if (!probe.rootOk)
      blockers.push(
        `Folder proyek ${project.root} tidak ditemukan di VM, mungkin terhapus. Hapus proyek ini dari panel dan deploy ulang dengan Deploy Otomatis.`,
      );
    if (!probe.unitOk)
      blockers.push(
        'Layanan systemd proyek ini tidak ditemukan di VM. Buka tab Proyek, hapus proyek ini, lalu deploy ulang dengan Deploy Otomatis.',
      );
    return {
      plan,
      state: probe.state,
      blockers,
      keep: {
        saved: project.keep,
        suggested: probe.suggested.filter((x) => !project.keep.includes(x)),
        chosen: keepChosen,
        protected: protectedForUser(project),
      },
      envMissing: probe.envMissing,
    };
  }

  const ready = (s: Session): void => {
    if (s.status !== 'ready' || !s.analysis || !s.sourceDir)
      throw new AppError(
        409,
        'not_ready',
        'Sesi ini belum siap diperbarui atau sudah selesai. Mulai lagi dari awal bila perlu.',
      );
  };

  app.post(
    '/api/vms/:vmId/autodeploy/:id/update-plan',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const { s, project } = updateSession(req, vm, userId);
      ready(s);
      const body = updateBody.parse(req.body ?? {});
      const v = await computeUpdate(req, vm, s, project, body);
      return {
        plan: {
          deps: v.plan.deps,
          blockers: v.blockers,
          warnings: v.plan.warnings,
          chosen: v.plan.chosen,
          steps: v.plan.steps,
          setup: v.plan.setup,
        },
        keep: v.keep,
        envMissing: v.envMissing,
        os: v.state.os.pretty,
      };
    },
  );

  // --- Eksekusi ------------------------------------------------------------------------------------------------

  const stepsFor = (s: Session, project: UpdateProject, view: UpdateView): UpdateSteps => {
    const a = s.analysis!;
    const sourceDir = s.sourceDir!;
    const keep = view.keep.chosen;
    if (project.kind === 'app')
      return appUpdateSteps({
        project,
        sourceDir,
        fromGit: s.source.kind === 'git',
        keep,
        setup: view.plan.setup,
        venv: project.family === 'python',
      });
    const out = a.staticDocRoot;
    return siteUpdateSteps({
      project,
      sourceDir,
      keep,
      composer: a.php?.composer === true,
      sqlite: a.php?.db === 'sqlite',
      migrate: view.plan.chosen.migrate,
      optimize: view.plan.chosen.optimize,
      buildFrontend: view.plan.chosen.buildFrontend,
      nodeStatic:
        a.family === 'node-static' && a.node
          ? {
              outDir: !out || out === '.' ? '.' : out,
              hasBuild: a.node.hasBuild,
              install:
                a.node.install === 'ci'
                  ? 'npm ci --no-audit --no-fund'
                  : 'npm install --no-audit --no-fund',
            }
          : null,
    });
  };

  const persist = (s: Session, project: UpdateProject, keep: string[]): void => {
    const now = Date.now();
    const git = s.source.kind === 'git' ? s.source : null;
    if (project.kind === 'site')
      db.prepare(
        'UPDATE sites SET keep_paths = ?, git_url = ?, git_branch = ?, updated_at = ? WHERE id = ? AND vm_id = ?',
      ).run(
        serializeKeep(keep),
        git?.url ?? project.gitUrl,
        git?.branch ?? project.gitBranch,
        now,
        project.id,
        s.vmId,
      );
    else
      db.prepare(
        'UPDATE vm_tasks SET keep_paths = ?, git_url = ?, git_branch = ?, updated_at = ? WHERE id = ? AND vm_id = ?',
      ).run(
        serializeKeep(keep),
        git?.url ?? project.gitUrl,
        git?.branch ?? project.gitBranch,
        now,
        project.id,
        s.vmId,
      );
  };

  app.post(
    '/api/vms/:vmId/autodeploy/:id/update-start',
    { config: rateLimit(5), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const { s, project } = updateSession(req, vm, userId);
      ready(s);
      const body = updateBody.parse(req.body ?? {});
      if (ctx.jobs.hasRunning(vm.id))
        throw new AppError(
          409,
          'job_running',
          'Masih ada proses lain yang berjalan di VM ini. Tunggu sampai selesai, lalu coba lagi.',
        );
      const a = s.analysis!;
      const view = await computeUpdate(req, vm, s, project, body);
      if (view.blockers.length)
        throw new AppError(
          409,
          'plan_blocked',
          `Pembaruan belum bisa dimulai: ${view.blockers.join(' ')}`,
        );
      const built = stepsFor(s, project, view);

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
            title: `Perbarui ${project.name}`,
            vmName: vm.name,
          },
          async (log, ctl) => {
            s.status = 'deploying';
            const meta = {
              family: a.family,
              framework: a.framework,
              source: s.source.kind,
              kept: view.keep.chosen.length,
            };
            try {
              await withVm(ctx, vm, async (lease) => {
                const run = (steps: Step[]) =>
                  runSteps(lease.client, privOpts(vm), steps, log, ctl);
                const inst = installSteps(view.plan.deploy, view.state);
                if (inst.length) {
                  log('\n== Memasang dependensi ==\n');
                  await run(inst);
                }
                log('\n== Memperbarui proyek ==\n');
                try {
                  await run(built.steps);
                } catch (e) {
                  if (built.recover.length) {
                    log('\n== Memulihkan keadaan sebelum pembaruan ==\n');
                    await run(built.recover).catch(() => undefined);
                  }
                  throw e;
                }
                persist(s, project, view.keep.chosen);
                await exec(vm, lease, ['rm', '-rf', '--', s.stage]).catch(() => undefined);
                log(`\n[SELESAI] ${project.name} berhasil diperbarui.\n`);
              });
              s.result = {
                kind: project.kind,
                id: project.id,
                name: project.name,
                domain: project.domain,
                port: null,
                main: false,
                accessPort: accessPortOf(project.kind, project.id),
              };
              s.status = 'done';
              s.error = null;
              audit.record({
                userId,
                vmId: vm.id,
                ip: req.ip,
                action: 'autodeploy.update',
                target: project.name,
                result: 'ok',
                meta,
              });
            } catch (e) {
              audit.record({
                userId,
                vmId: vm.id,
                ip: req.ip,
                action: 'autodeploy.update',
                target: project.name,
                result: 'fail',
                meta,
              });
              // Tidak ada yang baru terdaftar, jadi sesi tetap bisa dicoba lagi dengan source yang sama.
              s.status = 'ready';
              s.error = kit.userMessage(e);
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
      kit.rec(req, vm, userId, 'update_start', project.name, 'ok', {
        family: a.family,
        framework: a.framework,
        source: s.source.kind,
        kept: view.keep.chosen.length,
        installs: view.plan.deploy.installs.map((i) =>
          i.version ? `${i.item}:${i.version}` : i.item,
        ),
        migrate: view.plan.chosen.migrate,
      });
      return { session: kit.publicSession(s), job: toPublicJob(job, false) };
    },
  );
}
