import { createHash } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import type { VmRow } from '../../rbac/index.js';
import { execRemote } from '../../ssh/exec.js';
import type { Lease } from '../../ssh/pool.js';
import { MysqlDriver } from '../databases/mysql.js';
import type { DbInfo, EngineInfo } from '../databases/types.js';
import { defaultDocRootRel, DOMAIN_RE, type SiteKind } from '../sites/nginx.js';
import { privOpts } from '../vms/service.js';
import { envDatabase, parseDotenv, type EnvDb } from './dotenv.js';

export type CopyKind = 'site' | 'app';
export type SiteType = 'laravel' | 'php' | 'node' | 'static';

/** Folder proyek di CT: hanya di bawah /var/www atau /srv, tanpa ".." dan tanpa karakter khusus. */
export const SAFE_ROOT_RE = /^\/(?:var\/www|srv)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,3}$/;
/** Nama database yang boleh dikirim ke AWS (sintaks saja; keberadaannya dicek terhadap daftar di CT). */
export const DB_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,63}$/;
/** Batas satu kiriman ke AWS (kontrak penerima: 2 GB). */
export const MAX_SEND_BYTES = 2 * 1024 * 1024 * 1024;

export interface Source {
  kind: CopyKind;
  id: string;
  /** Nama tampilan: domain situs atau nama aplikasi. */
  title: string;
  domain: string;
  type: SiteType;
  rootPath: string;
  /** Relatif terhadap folder proyek: "" atau mis. "public". */
  docroot: string;
  php: string | null;
  /** Perintah mulai (hanya aplikasi Node). */
  start: string;
  webServer: 'nginx' | 'apache' | null;
  /** Path absolut berkas .env, atau null bila jenis situs tidak memakainya (statis). */
  envPath: string | null;
  /** Nama berkas env relatif terhadap folder proyek (untuk dikecualikan dari arsip). */
  envRel: string | null;
}

interface SiteRow {
  id: string;
  vm_id: string;
  domain: string;
  kind: SiteKind;
  php_version: string | null;
  root_path: string;
  web_server: 'nginx' | 'apache';
  doc_root: string | null;
}

interface TaskRow {
  id: string;
  vm_id: string;
  kind: string;
  name: string;
  domain: string | null;
  runtime: string | null;
  workdir: string;
  command: string;
  env_file: string | null;
}

const unsupported = (message: string) => new AppError(422, 'aws_unsupported', message);

/** Nama situs di AWS: deterministik dari domain (sama untuk setiap salinan), memenuhi ^[a-z0-9][a-z0-9-]{0,30}$. */
export function siteNameOf(domain: string): string {
  const base = domain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (base.length >= 1 && base.length <= 31) return base;
  const hash = createHash('sha1').update(domain).digest('hex').slice(0, 8);
  return `${base.slice(0, 22).replace(/-+$/, '')}-${hash}`;
}

/** Baca situs/aplikasi dari database panel (tanpa menyentuh CT) dan validasi bahwa jenisnya bisa disalin. */
export function loadSource(ctx: Ctx, vm: VmRow, kind: CopyKind, id: string): Source {
  if (kind === 'site') {
    const s = ctx.db.prepare('SELECT * FROM sites WHERE id = ? AND vm_id = ?').get(id, vm.id) as
      SiteRow | undefined;
    if (!s) throw notFound('Situs');
    if (!SAFE_ROOT_RE.test(s.root_path) || s.root_path.includes('..'))
      throw unsupported(
        'Folder situs ini tidak berada di /var/www atau /srv, jadi tidak bisa disalin.',
      );
    const rel = s.doc_root ?? defaultDocRootRel(s.kind);
    return {
      kind,
      id: s.id,
      title: s.domain,
      domain: s.domain,
      type: s.kind,
      rootPath: s.root_path,
      docroot: rel === '.' ? '' : rel,
      php: s.kind === 'static' ? null : s.php_version,
      start: '',
      webServer: s.web_server,
      envPath: s.kind === 'static' ? null : `${s.root_path}/.env`,
      envRel: s.kind === 'static' ? null : '.env',
    };
  }
  const t = ctx.db
    .prepare("SELECT * FROM vm_tasks WHERE id = ? AND vm_id = ? AND kind = 'app'")
    .get(id, vm.id) as TaskRow | undefined;
  if (!t) throw notFound('Aplikasi');
  if (t.runtime !== 'node')
    throw unsupported(
      'Penerima di AWS baru mendukung situs Laravel, PHP, statis, dan aplikasi Node.js. Aplikasi Python atau jenis lain belum bisa disalin.',
    );
  if (!t.domain)
    throw unsupported(
      'Aplikasi ini tidak punya domain. AWS memilih situs menurut domain, jadi isi domain aplikasi dulu di menu Website.',
    );
  if (!SAFE_ROOT_RE.test(t.workdir) || t.workdir.includes('..'))
    throw unsupported(
      'Folder aplikasi ini tidak berada di /var/www atau /srv, jadi tidak bisa disalin.',
    );
  const envRel = t.env_file ?? '.env';
  return {
    kind,
    id: t.id,
    title: t.name,
    domain: t.domain,
    type: 'node',
    rootPath: t.workdir,
    docroot: '',
    php: null,
    start: t.command,
    webServer: null,
    envPath: `${t.workdir}/${envRel}`,
    envRel,
  };
}

export interface Inspection {
  envPresent: boolean;
  /** Isi .env (hanya di memori selama job; tidak pernah dicatat). Kosong bila tidak ada. */
  envContent: string;
  envDb: EnvDb | null;
  dbEngine: Pick<EngineInfo, 'flavor' | 'version' | 'managed' | 'problem'> | null;
  databases: DbInfo[];
  fileBytes: number;
  warnings: string[];
}

const ENV_MAX_BYTES = 256 * 1024;

/**
 * Baca keadaan situs di CT. HANYA operasi baca (test, cat, du, grep, daftar database): situs client sedang berjalan.
 * Semua perintah berupa argv tetap; path berasal dari database panel dan sudah divalidasi SAFE_ROOT_RE.
 */
export async function inspectSource(
  vm: VmRow,
  lease: Lease,
  src: Source,
  workersHint: { hasWorkers: boolean },
): Promise<Inspection> {
  const opts = privOpts(vm);
  const run = (argv: string[], timeoutMs = 20_000, maxBytes?: number) =>
    execRemote(lease.client, argv, { ...opts, timeoutMs, ...(maxBytes ? { maxBytes } : {}) });
  const warnings: string[] = [];

  if ((await run(['test', '-d', src.rootPath])).code !== 0)
    throw new AppError(
      409,
      'aws_src_missing',
      `Folder ${src.rootPath} tidak ada di CT. Periksa situsnya di menu Website, lalu coba lagi.`,
    );

  // Ukuran berkas (perkiraan; arsip akhir dikompres).
  let fileBytes = 0;
  const du = await run(
    ['du', '-sb', '--exclude=node_modules', '--exclude=.git', '--', src.rootPath],
    90_000,
  ).catch(() => null);
  const parsed = du && du.code === 0 ? Number(du.stdout.split(/\s+/)[0]) : NaN;
  if (Number.isFinite(parsed)) fileBytes = parsed;
  else warnings.push('Ukuran folder situs tidak terbaca; pemeriksaan ruang disk di AWS dilewati.');

  // .env
  let envPresent = false;
  let envContent = '';
  if (src.envPath) {
    if ((await run(['test', '-f', src.envPath])).code === 0) {
      const r = await run(['cat', '--', src.envPath], 20_000, ENV_MAX_BYTES);
      if (r.code === 0 && !r.truncated) {
        envPresent = true;
        envContent = r.stdout;
      } else if (r.truncated) {
        warnings.push('Berkas .env lebih dari 256 KB, jadi tidak disalin. Periksa isinya.');
      }
    }
  }
  const envVars = envPresent ? parseDotenv(envContent) : {};
  const envDb = envPresent ? envDatabase(envVars) : null;

  // Database di CT (hanya MySQL/MariaDB yang didukung penerima).
  const driver = new MysqlDriver(lease.client, opts);
  let dbEngine: Inspection['dbEngine'];
  let databases: DbInfo[] = [];
  try {
    const info = await driver.info();
    dbEngine = {
      flavor: info.flavor,
      version: info.version,
      managed: info.managed,
      ...(info.problem ? { problem: info.problem } : {}),
    };
    if (info.managed) databases = await driver.listDatabases();
  } catch {
    dbEngine = null;
  }
  if (envDb?.engine === 'pgsql')
    warnings.push(
      'Situs ini memakai PostgreSQL. Penerima di AWS baru mendukung MySQL/MariaDB, jadi data database tidak disalin; pindahkan manual.',
    );
  if (envDb?.engine === 'other')
    warnings.push(
      'Situs ini memakai database selain MySQL/MariaDB (mis. SQLite). Berkas SQLite ikut tersalin sebagai berkas biasa; jenis lain perlu dipindah manual.',
    );

  // Peringatan per jenis.
  if (src.type === 'laravel' && (await run(['test', '-d', `${src.rootPath}/vendor`])).code !== 0)
    warnings.push(
      'Folder vendor tidak ada di situs Laravel ini. AWS tidak menjalankan composer; jalankan composer install di CT lebih dulu.',
    );
  if (src.type === 'node') {
    if (src.start.includes('{PORT}'))
      warnings.push(
        'Perintah mulai memakai {PORT}. AWS memberi port lewat variabel PORT, jadi pastikan aplikasi membaca process.env.PORT.',
      );
    const grep = await run(
      [
        'grep',
        '-rEl',
        '--include=*.js',
        '--include=*.mjs',
        '--include=*.cjs',
        '--include=*.ts',
        '--exclude-dir=node_modules',
        '--exclude-dir=.git',
        '--exclude-dir=dist',
        '-e',
        '\\.listen\\([[:space:]]*[0-9]{2,5}[[:space:]]*[,)]',
        '--',
        src.rootPath,
      ],
      25_000,
      16 * 1024,
    ).catch(() => null);
    if (grep && grep.code === 0 && grep.stdout.trim())
      warnings.push(
        'Aplikasi Node ini memakai port tetap (mis. listen(3000)). AWS memberi port lewat variabel PORT; ubah menjadi listen(process.env.PORT).',
      );
    if ((await run(['test', '-f', `${src.rootPath}/package-lock.json`])).code !== 0)
      warnings.push(
        'package-lock.json tidak ada. AWS memasang dependensi dengan npm ci, yang butuh berkas itu.',
      );
  }
  if (src.webServer === 'apache') {
    const ht = `${src.rootPath}${src.docroot ? `/${src.docroot}` : ''}/.htaccess`;
    const r = await run(['cat', '--', ht], 15_000, 64 * 1024).catch(() => null);
    if (r && r.code === 0) {
      const standardLaravel =
        src.type === 'laravel' &&
        /RewriteRule \^ index\.php \[L\]/.test(r.stdout) &&
        r.stdout.split('\n').length < 40;
      if (!standardLaravel)
        warnings.push(
          'Situs ini memakai Apache dan punya .htaccess. AWS memakai Nginx dan mengabaikan .htaccess, jadi aturan rewrite/akses di dalamnya perlu dibuat ulang.',
        );
    }
  }
  if (workersHint.hasWorkers && src.type === 'laravel')
    warnings.push(
      'Situs ini punya jadwal/worker di CT. Aktifkan "Jalankan worker dan scheduler" bila AWS harus menjalankannya saat melayani pengunjung.',
    );

  return { envPresent, envContent, envDb, dbEngine, databases, fileBytes, warnings };
}

/** Apakah ada jadwal atau worker di CT yang terkait dengan situs ini (folder kerjanya di dalam folder situs). */
export function hasWorkersFor(ctx: Ctx, vm: VmRow, src: Source): boolean {
  if (src.kind !== 'site') return false;
  const rows = ctx.db
    .prepare("SELECT workdir, site_id FROM vm_tasks WHERE vm_id = ? AND kind IN ('worker', 'cron')")
    .all(vm.id) as { workdir: string; site_id: string | null }[];
  return rows.some(
    (r) =>
      r.site_id === src.id ||
      r.workdir === src.rootPath ||
      r.workdir.startsWith(`${src.rootPath}/`),
  );
}

export type DbMode = 'auto' | 'name' | 'none' | 'manual';
export interface DbChoice {
  mode: DbMode;
  name?: string;
}

export interface ResolvedDb {
  /** null = situs tanpa database. */
  name: string | null;
  /** false = siapkan database di AWS tetapi datanya diisi manual. */
  copy: boolean;
}

/** Tentukan database yang dipakai dari pilihan admin dan isi .env. Melempar galat bila pilihan tidak masuk akal. */
export function resolveDb(choice: DbChoice, insp: Inspection): ResolvedDb {
  const fromEnv = insp.envDb?.engine === 'mysql' ? insp.envDb.database : null;
  switch (choice.mode) {
    case 'none':
      return { name: null, copy: false };
    case 'auto': {
      if (!fromEnv) return { name: null, copy: false };
      return { name: fromEnv, copy: true };
    }
    case 'manual': {
      const n = choice.name ?? fromEnv;
      if (!n)
        throw new AppError(
          400,
          'aws_db_name',
          'Isi nama database untuk disiapkan di AWS, atau pilih "Tanpa database".',
        );
      return { name: n, copy: false };
    }
    case 'name': {
      if (!choice.name) throw new AppError(400, 'aws_db_name', 'Pilih database yang akan disalin.');
      return { name: choice.name, copy: true };
    }
  }
}

/** Pastikan database yang akan disalin benar-benar ada dan bisa dikelola panel di CT. */
export function assertCopyable(db: ResolvedDb, insp: Inspection): void {
  if (!db.name || !db.copy) return;
  if (!insp.dbEngine?.managed)
    throw new AppError(
      409,
      'aws_db_unmanaged',
      `Panel tidak bisa membaca database di CT ini${insp.dbEngine?.problem ? ` (${insp.dbEngine.problem})` : ''}. Pakai "Salin tanpa data database", lalu pindahkan datanya manual.`,
    );
  if (!insp.databases.some((d) => d.name === db.name))
    throw new AppError(
      404,
      'aws_db_unknown',
      `Database "${db.name}" tidak ditemukan di CT. Pilih database lain dari daftar, atau pilih "Tanpa database".`,
    );
}

export interface ManifestInput {
  src: Source;
  extraDomains: string[];
  workers: boolean;
  db: ResolvedDb;
  dbEngineLabel: string;
  dbUser?: string;
  dbPassword?: string;
  /** true HANYA bila admin memilih menimpa situs yang sedang aktif di AWS. */
  overwrite?: boolean;
  size: number;
}

export interface Manifest {
  name: string;
  domains: string[];
  type: SiteType;
  docroot: string;
  php: string;
  start: string;
  workers: boolean;
  database: null | {
    name: string;
    engine: string;
    copy: boolean;
    user?: string;
    password?: string;
  };
  size: number;
  /** Hanya ada (true) bila admin memilih menimpa; tidak pernah dikirim dalam keadaan lain. */
  timpa?: true;
}

export function buildManifest(i: ManifestInput): Manifest {
  const domains = [...new Set([i.src.domain, ...i.extraDomains])];
  for (const d of domains) if (!DOMAIN_RE.test(d)) throw new Error('Domain tidak valid');
  return {
    name: siteNameOf(i.src.domain),
    domains,
    type: i.src.type,
    docroot: i.src.docroot,
    php: i.src.php ?? '',
    start: i.src.type === 'node' ? i.src.start : '',
    workers: i.workers,
    database: i.db.name
      ? {
          name: i.db.name,
          engine: i.dbEngineLabel,
          copy: i.db.copy,
          ...(i.dbUser ? { user: i.dbUser } : {}),
          ...(i.dbPassword ? { password: i.dbPassword } : {}),
        }
      : null,
    size: Math.max(0, Math.round(i.size)),
    ...(i.overwrite === true ? { timpa: true as const } : {}),
  };
}

/** Argumen tar (argv tetap) untuk arsip folder proyek. Dijalankan dari folder proyek, bukan folder public. */
export function tarArgv(src: Source): string[] {
  const excludes = [
    './.env',
    './.git',
    'node_modules',
    './public/storage',
    './storage/logs/*',
    './storage/framework/cache/*',
    './storage/framework/sessions/*',
    './storage/framework/views/*',
    './storage/framework/down',
    './bootstrap/cache/*.php',
  ];
  if (src.envRel && src.envRel !== '.env') excludes.push(`./${src.envRel}`);
  return ['tar', '-C', src.rootPath, '-czf', '-', ...excludes.map((e) => `--exclude=${e}`), '.'];
}
