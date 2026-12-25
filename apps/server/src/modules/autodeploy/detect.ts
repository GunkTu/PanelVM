/**
 * Mendeteksi jenis proyek (Laravel, PHP, statis, Node.js, Python) dan kebutuhannya dari isi source code yang sudah
 * diletakkan di folder staging di VM.
 *
 * Aturan keamanan: isi source adalah data tidak tepercaya. Panel hanya membaca berkas dari daftar tetap (satu skrip
 * statis, tanpa interpolasi), mengurai dengan JSON.parse/regex, dan SETIAP nilai turunan yang nantinya masuk ke
 * perintah (modul Python, berkas utama Node, perintah start) divalidasi dengan regex ketat. Tidak ada skrip dari
 * source (package.json "scripts", Procfile, dll.) yang dieksekusi apa adanya; yang dijalankan hanya perintah
 * dari templat tetap di kode ini dan nama script `build`/`start` lewat `npm run`.
 */
import { commandProblem } from '../tasks/spec.js';
import { DOC_ROOT_RE } from '../sites/nginx.js';
import { satisfies } from './version.js';

// ---------------------------------------------------------------------------------------------
// Snapshot: apa yang dibaca dari VM
// ---------------------------------------------------------------------------------------------

/** Berkas yang isinya dibaca (maks. 128 KB per berkas). Daftar tetap. */
export const READ_FILES = [
  'composer.json',
  'package.json',
  '.nvmrc',
  '.node-version',
  'requirements.txt',
  'pyproject.toml',
  'Pipfile',
  'runtime.txt',
  '.python-version',
  'Procfile',
  'manage.py',
  '.env.example',
  '.env.sample',
  '.env.template',
  'database/seeders/DatabaseSeeder.php',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'nuxt.config.js',
  'nuxt.config.ts',
  'vite.config.js',
  'vite.config.ts',
  'vite.config.mjs',
  'angular.json',
  'svelte.config.js',
  'astro.config.mjs',
  'app.py',
  'main.py',
  'wsgi.py',
  'asgi.py',
  'server.py',
  'run.py',
  'application.py',
  'app/__init__.py',
  'app/main.py',
  'src/main.py',
  'src/app.py',
  'api/main.py',
] as const;

/** Berkas/folder yang hanya dicek keberadaannya. Daftar tetap. */
export const MARKERS = [
  'artisan',
  'composer.lock',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'index.php',
  'index.html',
  'public/index.php',
  'public/index.html',
  'public/build/manifest.json',
  'public/mix-manifest.json',
  'wp-config.php',
  'wp-config-sample.php',
  'wp-content',
  'vendor/autoload.php',
  'node_modules',
  'database/database.sqlite',
  'server.js',
  'app.js',
  'index.js',
  'main.js',
  'src/index.js',
  'src/server.js',
  'src/main.js',
  'dist/main.js',
  'dist/index.js',
  'dist/server.js',
  '.git',
] as const;

/**
 * Skrip pembaca snapshot. STATIS: nama berkas berasal dari konstanta di atas; folder dan token dikirim sebagai
 * parameter posisi ($1, $2). Token acak per-eksekusi memisahkan bagian keluaran supaya isi berkas tidak bisa
 * memalsukan batas bagian.
 */
export const SNAPSHOT_SCRIPT = `cd "$1" || exit 2; t="$2"
echo "$t:LS"; ls -A | head -n 300
for f in ${READ_FILES.map((f) => `'${f}'`).join(' ')}; do
  if [ -f "$f" ]; then echo "$t:FILE:$f"; head -c 131072 -- "$f"; echo; fi
done
echo "$t:MARK"
for f in ${MARKERS.map((f) => `'${f}'`).join(' ')}; do [ -e "$f" ] && echo "$f"; done
echo "$t:WSGI"; find . -maxdepth 3 \\( -name wsgi.py -o -name asgi.py \\) -not -path './node_modules/*' -not -path './venv/*' -not -path './.venv/*' -not -path './.git/*' 2>/dev/null | head -n 20
echo "$t:END"
exit 0
`;

export interface Snapshot {
  entries: string[];
  files: Map<string, string>;
  markers: Set<string>;
  wsgi: string[];
}

export function parseSnapshot(out: string, token: string): Snapshot {
  const snap: Snapshot = { entries: [], files: new Map(), markers: new Set(), wsgi: [] };
  let section: 'none' | 'ls' | 'file' | 'mark' | 'wsgi' = 'none';
  let file = '';
  let buf: string[] = [];
  const flush = () => {
    if (section === 'file' && file) snap.files.set(file, buf.join('\n').replace(/\n$/, ''));
    buf = [];
  };
  for (const line of out.split('\n')) {
    if (line.startsWith(`${token}:`)) {
      flush();
      const tag = line.slice(token.length + 1);
      if (tag === 'LS') section = 'ls';
      else if (tag === 'MARK') section = 'mark';
      else if (tag === 'WSGI') section = 'wsgi';
      else if (tag === 'END') section = 'none';
      else if (tag.startsWith('FILE:')) {
        section = 'file';
        file = tag.slice(5);
        if (!(READ_FILES as readonly string[]).includes(file)) file = ''; // nama di luar daftar diabaikan
      }
      continue;
    }
    if (section === 'ls' && line) snap.entries.push(line);
    else if (section === 'file') buf.push(line);
    else if (section === 'mark' && (MARKERS as readonly string[]).includes(line))
      snap.markers.add(line);
    else if (section === 'wsgi' && /^\.\/[A-Za-z0-9_./-]+\.py$/.test(line)) snap.wsgi.push(line);
  }
  flush();
  return snap;
}

// ---------------------------------------------------------------------------------------------
// Hasil analisis
// ---------------------------------------------------------------------------------------------

export type Family = 'php' | 'node-server' | 'node-static' | 'python' | 'static' | 'unknown';

export interface PhpInfo {
  siteKind: 'laravel' | 'php';
  /** Semua batas harus terpenuhi (composer.json + minimum bawaan versi Laravel). */
  constraints: string[];
  /** Versi PHP dari daftar yang dikenal yang memenuhi semua batas. */
  compatible: string[];
  /** Ekstensi yang diminta composer.json (huruf kecil, tanpa awalan "ext-"). */
  extensions: string[];
  /** Folder dokumen relatif; null = bawaan jenis situs. */
  docRoot: string | null;
  db: 'mysql' | 'pgsql' | 'sqlite' | null;
  redis: boolean;
  /** Ada aset frontend (Vite/Mix) yang belum dibuild dan harus dibuild dengan Node. */
  frontendBuild: boolean;
  composer: boolean;
  wordpress: boolean;
  /** Seeder Laravel di source: `custom` ada isinya, `default` bawaan (membuat akun uji), `none` tidak ada/kosong. */
  seeder: 'none' | 'default' | 'custom';
  /** Faker hanya ada di require-dev, padahal seeder lazim memakainya. */
  seedNeedsDev: boolean;
  /** Source sudah membawa berkas database SQLite (bisa jadi sudah berisi data). */
  sqliteShipped: boolean;
}

export interface NodeInfo {
  constraint: string | null;
  pm: 'npm' | 'yarn' | 'pnpm' | 'bun';
  /** `npm ci` bila ada package-lock.json, selain itu `npm install`. */
  install: 'ci' | 'install';
  hasBuild: boolean;
  /** Perintah menjalankan aplikasi (boleh memuat {PORT}); null untuk situs statis. */
  start: string | null;
  /** Folder hasil build relatif (situs statis). */
  outDir: string | null;
  /** Paket bawaan yang perlu alat kompilasi (build-essential). */
  native: string[];
}

export interface PythonInfo {
  constraint: string | null;
  install: 'requirements' | 'pyproject';
  /** Perintah menjalankan aplikasi, relatif terhadap folder proyek (`venv/bin/...`). */
  start: string;
  /** Berkas pembungkus yang ditulis panel (pola factory Flask), atau null. */
  shim: { file: string; content: string } | null;
  /** Paket yang ditambahkan ke venv bila belum ada di requirements (gunicorn/uvicorn). */
  extraPackages: string[];
  /** Paket apt untuk membangun dependensi yang butuh kompilasi. */
  systemPackages: string[];
  django: boolean;
}

export interface Analysis {
  family: Family;
  framework: string;
  label: string;
  /** Fakta singkat yang menjelaskan kenapa jenis ini dipilih. */
  hints: string[];
  warnings: string[];
  /** Hal yang menghalangi deploy otomatis (pengguna diminta memperbaiki source atau memakai fitur manual). */
  problems: string[];
  php: PhpInfo | null;
  node: NodeInfo | null;
  python: PythonInfo | null;
  /** Folder dokumen situs statis (relatif). */
  staticDocRoot: string | null;
  /** Contoh variabel lingkungan dari .env.example (untuk aplikasi Node/Python); rahasia dikosongkan. */
  env: { key: string; value: string }[];
}

export const KNOWN_PHP_VERSIONS = ['7.4', '8.0', '8.1', '8.2', '8.3', '8.4'] as const;
/** Urutan preferensi saat beberapa versi memenuhi batas: yang mapan dulu. */
export const PHP_PREFERENCE = ['8.3', '8.2', '8.4', '8.1', '8.0', '7.4'] as const;

/** Versi PHP minimum menurut versi mayor laravel/framework. */
const LARAVEL_MIN_PHP: Record<number, string> = {
  6: '7.2',
  7: '7.2.5',
  8: '7.3',
  9: '8.0',
  10: '8.1',
  11: '8.2',
  12: '8.2',
};

/** Ekstensi PHP yang sudah ada di paket dasar panel atau bawaan php-common; tidak perlu paket tambahan. */
const BUILTIN_EXT = new Set([
  'core',
  'ctype',
  'curl',
  'date',
  'dom',
  'exif',
  'fileinfo',
  'filter',
  'ftp',
  'gd',
  'gettext',
  'hash',
  'iconv',
  'intl',
  'json',
  'libxml',
  'mbstring',
  'mysqli',
  'mysqlnd',
  'openssl',
  'pcntl',
  'pcre',
  'pdo',
  'pdo_mysql',
  'pdo_pgsql',
  'pdo_sqlite',
  'pgsql',
  'phar',
  'posix',
  'readline',
  'reflection',
  'session',
  'simplexml',
  'sockets',
  'sodium',
  'spl',
  'sqlite3',
  'standard',
  'tokenizer',
  'xml',
  'xmlreader',
  'xmlwriter',
  'zip',
  'zlib',
  'bcmath',
  'calendar',
  'sysvsem',
  'sysvshm',
  'sysvmsg',
  'shmop',
]);
/** Ekstensi yang bisa dipasang panel sebagai paket tambahan. */
export const INSTALLABLE_EXT = ['redis', 'imagick', 'soap', 'gmp', 'ldap'] as const;

const SECRET_KEY =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|PRIVATE|API_?KEY|APP_KEY|_KEY$|CREDENTIAL|DSN)/i;
const SAFE_REL = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,3}$/;
const SAFE_MODULE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const emptyAnalysis = (): Analysis => ({
  family: 'unknown',
  framework: 'unknown',
  label: 'Tidak dikenali',
  hints: [],
  warnings: [],
  problems: [],
  php: null,
  node: null,
  python: null,
  staticDocRoot: null,
  env: [],
});

function parseJson(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** KEY=value dari .env contoh: baris aktif saja; nilai rahasia dikosongkan; PORT dan NODE_ENV diatur panel. */
export function parseEnvExample(text: string | undefined): { key: string; value: string }[] {
  if (!text) return [];
  const out: { key: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    if (key === 'PORT' || key === 'NODE_ENV' || seen.has(key)) continue;
    seen.add(key);
    let value = m[2]!.trim();
    const q = value[0] === '"' || value[0] === "'" ? value[0] : null;
    if (q) {
      const end = value.indexOf(q, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else value = value.replace(/\s+#.*$/, '');
    if (SECRET_KEY.test(key) || value.length > 200 || /[\n\r\0]/.test(value)) value = '';
    out.push({ key, value });
    if (out.length >= 50) break;
  }
  return out;
}

function envValue(text: string | undefined, key: string): string | null {
  if (!text) return null;
  for (const raw of text.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (m && m[1] === key)
      return m[2]!
        .replace(/\s+#.*$/, '')
        .replace(/^["']|["']$/g, '')
        .trim();
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// PHP
// ---------------------------------------------------------------------------------------------

/** Menilai DatabaseSeeder. Komentar satu baris penuh dan blok komentar diabaikan. */
function classifySeeder(text: string | undefined): PhpInfo['seeder'] {
  if (text === undefined) return 'none';
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*(\/\/|#(?!\[)).*$/gm, '');
  if (!/function\s+run\s*\(/.test(code)) return 'none';
  if (/function\s+run\s*\([^)]*\)\s*(:\s*void\s*)?\{\s*\}/.test(code)) return 'none';
  return code.includes('test@example.com') ? 'default' : 'custom';
}

function analyzePhp(snap: Snapshot, a: Analysis): void {
  const composer = parseJson(snap.files.get('composer.json'));
  const require = obj(composer?.require);
  const has = (name: string) => Object.hasOwn(require, name);
  const laravelDep = str(require['laravel/framework']);
  const isLaravel = snap.markers.has('artisan') && (laravelDep !== null || composer === null);

  const envText = snap.files.get('.env.example') ?? snap.files.get('.env.sample');
  const wordpress =
    snap.markers.has('wp-config.php') ||
    snap.markers.has('wp-config-sample.php') ||
    snap.markers.has('wp-content');

  const constraints: string[] = [];
  const phpReq = str(require.php);
  if (phpReq) constraints.push(phpReq);
  const platformPhp = str(obj(obj(composer?.config).platform).php);
  if (!phpReq && platformPhp) constraints.push(platformPhp);
  let laravelMajor: number | null = null;
  if (laravelDep) {
    const m = /(\d+)/.exec(laravelDep);
    laravelMajor = m ? Number(m[1]) : null;
    const min = laravelMajor ? LARAVEL_MIN_PHP[laravelMajor] : undefined;
    if (min) constraints.push(`>=${min}`);
  }
  const compatible = KNOWN_PHP_VERSIONS.filter((v) => constraints.every((c) => satisfies(v, c)));

  const extensions = Object.keys(require)
    .filter((k) => k.toLowerCase().startsWith('ext-'))
    .map((k) => k.slice(4).toLowerCase());

  const dbConn = envValue(envText, 'DB_CONNECTION')?.toLowerCase() ?? null;
  const db: PhpInfo['db'] =
    dbConn === 'sqlite'
      ? 'sqlite'
      : dbConn === 'pgsql' || dbConn === 'postgres' || dbConn === 'postgresql'
        ? 'pgsql'
        : dbConn === 'mysql' || dbConn === 'mariadb'
          ? 'mysql'
          : isLaravel
            ? 'mysql'
            : wordpress
              ? 'mysql'
              : null;

  const usesRedis = ['CACHE_DRIVER', 'CACHE_STORE', 'SESSION_DRIVER', 'QUEUE_CONNECTION'].some(
    (k) => envValue(envText, k)?.toLowerCase() === 'redis',
  );
  const predis = has('predis/predis');
  const redis = usesRedis || extensions.includes('redis');

  const pkg = parseJson(snap.files.get('package.json'));
  const pkgDeps = { ...obj(pkg?.dependencies), ...obj(pkg?.devDependencies) };
  const buildScript = str(obj(pkg?.scripts).build);
  const builder = [
    'vite',
    'laravel-mix',
    'webpack',
    'laravel-vite-plugin',
    '@vitejs/plugin-vue',
  ].some((d) => Object.hasOwn(pkgDeps, d));
  const built =
    snap.markers.has('public/build/manifest.json') || snap.markers.has('public/mix-manifest.json');
  const frontendBuild = isLaravel && !!buildScript && builder && !built;

  let docRoot: string | null = null;
  let framework = 'php';
  let label = 'Aplikasi PHP';
  if (isLaravel) {
    framework = 'laravel';
    label = laravelMajor ? `Laravel ${laravelMajor}` : 'Laravel';
  } else if (has('symfony/framework-bundle')) {
    framework = 'symfony';
    label = 'Symfony';
    docRoot = 'public';
  } else if (has('codeigniter4/framework')) {
    framework = 'codeigniter';
    label = 'CodeIgniter 4';
    docRoot = 'public';
  } else if (wordpress) {
    framework = 'wordpress';
    label = 'WordPress';
  } else if (!snap.markers.has('index.php') && snap.markers.has('public/index.php')) {
    docRoot = 'public';
  }
  if (docRoot && !DOC_ROOT_RE.test(docRoot)) docRoot = null;

  a.family = 'php';
  a.framework = framework;
  a.label = label;
  a.php = {
    siteKind: isLaravel ? 'laravel' : 'php',
    constraints,
    compatible,
    extensions: [...new Set(extensions)],
    docRoot,
    db,
    redis,
    frontendBuild,
    composer: composer !== null,
    wordpress,
    seeder: isLaravel
      ? classifySeeder(snap.files.get('database/seeders/DatabaseSeeder.php'))
      : 'none',
    seedNeedsDev:
      Object.hasOwn(obj(composer?.['require-dev']), 'fakerphp/faker') && !has('fakerphp/faker'),
    sqliteShipped: snap.markers.has('database/database.sqlite'),
  };
  if (isLaravel)
    a.hints.push(
      laravelDep
        ? `composer.json memakai laravel/framework ${laravelDep}`
        : 'berkas artisan ditemukan',
    );
  else if (composer) a.hints.push('composer.json ditemukan');
  if (phpReq) a.hints.push(`membutuhkan PHP ${phpReq}`);
  else if (constraints.length) a.hints.push(`PHP minimum mengikuti Laravel ${laravelMajor}`);
  if (frontendBuild)
    a.hints.push('aset frontend (Vite/Mix) belum dibuild, akan dibuild dengan Node.js');
  if (compatible.length === 0)
    a.problems.push(
      `Tidak ada versi PHP yang dikenal panel (${KNOWN_PHP_VERSIONS.join(', ')}) yang memenuhi syarat ${constraints.join(' dan ')}. Periksa "require.php" di composer.json.`,
    );
  if (isLaravel && !composer)
    a.warnings.push(
      'composer.json tidak terbaca; dependensi Laravel tidak bisa dipasang otomatis.',
    );
  for (const e of a.php.extensions) {
    if (!BUILTIN_EXT.has(e) && !(INSTALLABLE_EXT as readonly string[]).includes(e))
      a.warnings.push(
        `Ekstensi PHP "${e}" diminta composer.json tetapi belum bisa dipasang otomatis oleh panel. Pasang manual lewat terminal bila composer install gagal.`,
      );
  }
  if (redis && !predis)
    a.hints.push('contoh .env memakai Redis, jadi Redis dan ekstensi PHP redis ikut dipasang');
  if (db === 'pgsql')
    a.warnings.push(
      'Aplikasi memakai PostgreSQL. Panel belum membuat database PostgreSQL otomatis di deploy ini: siapkan lewat menu Database, lalu isi .env.',
    );
  if (wordpress)
    a.warnings.push(
      'WordPress dikenali. Database TIDAK dibuat otomatis: setelah deploy, buat lewat menu "Siapkan database" pada situsnya, lalu isi nama database, user, dan password di installer WordPress.',
    );
}

// ---------------------------------------------------------------------------------------------
// Node.js
// ---------------------------------------------------------------------------------------------

const NATIVE_NODE = [
  'bcrypt',
  'canvas',
  'sqlite3',
  'better-sqlite3',
  'node-sass',
  'argon2',
  'sharp-libvips',
  'node-gyp',
  'grpc',
  'bufferutil',
  'utf-8-validate',
  'node-pty',
];

const withVer = (name: string, v: string): string => (v ? `${name} ${v}` : name);

function outDirFor(snap: Snapshot, defaultDir: string, configFile?: string): string {
  const cfg = configFile ? snap.files.get(configFile) : undefined;
  const m = cfg ? /outDir\s*:\s*['"`]([^'"`]+)['"`]/.exec(cfg) : null;
  const dir = m?.[1]?.replace(/^\.\//, '').replace(/\/$/, '');
  return dir && DOC_ROOT_RE.test(dir) && dir !== '.' ? dir : defaultDir;
}

function angularOutDir(angularJson: string | undefined): string | null {
  const j = parseJson(angularJson);
  const projects = obj(j?.projects);
  for (const p of Object.values(projects)) {
    const build = obj(obj(obj(p).architect).build);
    const opt = obj(build.options);
    const op = opt.outputPath;
    let base: string | null = null;
    let browser: string | null = null;
    if (typeof op === 'string') base = op;
    else if (op && typeof op === 'object') {
      base = str(obj(op).base);
      browser = str(obj(op).browser);
    }
    if (!base) continue;
    const isApp = String(build.builder ?? '').includes('application'); // Angular 17+: <out>/browser
    const dir =
      browser === '' ? base : `${base}${isApp || browser ? `/${browser ?? 'browser'}` : ''}`;
    const clean = dir.replace(/^\.\//, '').replace(/\/$/, '');
    if (DOC_ROOT_RE.test(clean)) return clean;
  }
  return null;
}

function mainFile(pkgMain: string | null, snap: Snapshot): string | null {
  const ok = (f: string) => SAFE_REL.test(f) && !f.includes('..');
  if (pkgMain) {
    const f = pkgMain.replace(/^\.\//, '');
    if (ok(f) && /\.(c|m)?js$/.test(f)) return f;
  }
  for (const f of [
    'server.js',
    'app.js',
    'index.js',
    'main.js',
    'src/server.js',
    'src/index.js',
    'src/main.js',
    'dist/server.js',
    'dist/index.js',
  ])
    if (snap.markers.has(f)) return f;
  return null;
}

/** Baca `web:` dari Procfile (gaya Heroku) dan ubah ke perintah aman; null bila tidak bisa dipakai. */
export function procfileWeb(text: string | undefined, runtime: 'node' | 'python'): string | null {
  const line = text?.split('\n').find((l) => /^web\s*:/.test(l.trim()));
  if (!line) return null;
  let cmd = line.replace(/^\s*web\s*:\s*/, '').trim();
  cmd = cmd
    .replaceAll('0.0.0.0', '127.0.0.1')
    .replaceAll('${PORT}', '{PORT}')
    .replaceAll('$PORT', '{PORT}');
  if (runtime === 'python') {
    const first = cmd.split(' ')[0]!;
    if (['gunicorn', 'uvicorn', 'hypercorn', 'daphne', 'waitress-serve'].includes(first))
      cmd = `venv/bin/${cmd}`;
    else if (first === 'python' || first === 'python3')
      cmd = cmd.replace(/^python3?/, 'venv/bin/python');
  }
  return commandProblem(cmd) ? null : cmd;
}

function analyzeNode(snap: Snapshot, a: Analysis): void {
  const pkg = parseJson(snap.files.get('package.json'));
  if (!pkg) {
    a.family = 'unknown';
    a.problems.push(
      'package.json ada tetapi bukan JSON yang valid. Perbaiki berkasnya lalu coba lagi.',
    );
    return;
  }
  const deps = { ...obj(pkg.dependencies), ...obj(pkg.devDependencies) };
  const has = (d: string) => Object.hasOwn(deps, d);
  const ver = (d: string) => str(deps[d]) ?? '';
  const major = (d: string) => /(\d+)/.exec(ver(d))?.[1] ?? '';
  const scripts = obj(pkg.scripts);
  const hasStartScript = str(scripts.start) !== null;
  const hasBuild = str(scripts.build) !== null;
  const nvmrc = (snap.files.get('.nvmrc') ?? snap.files.get('.node-version') ?? '').trim();
  const engines = str(obj(pkg.engines).node);
  const constraint =
    engines ?? (/^v?\d+(\.\d+){0,2}$/.test(nvmrc) ? nvmrc.replace(/^v/, '') : null);
  const pm: NodeInfo['pm'] = snap.markers.has('pnpm-lock.yaml')
    ? 'pnpm'
    : snap.markers.has('yarn.lock')
      ? 'yarn'
      : snap.markers.has('bun.lockb')
        ? 'bun'
        : 'npm';
  const native = NATIVE_NODE.filter((d) => has(d));

  const node: NodeInfo = {
    constraint,
    pm,
    install: snap.markers.has('package-lock.json') ? 'ci' : 'install',
    hasBuild,
    start: null,
    outDir: null,
    native,
  };
  a.node = node;
  a.hints.push('package.json ditemukan');
  if (constraint) a.hints.push(`membutuhkan Node.js ${constraint}`);
  if (pm !== 'npm')
    a.warnings.push(
      `Proyek memakai ${pm} (ada ${pm === 'pnpm' ? 'pnpm-lock.yaml' : pm === 'yarn' ? 'yarn.lock' : 'bun.lockb'}), sedangkan panel memasang paket dengan npm dan mengabaikan lockfile itu. Versi paket bisa sedikit berbeda dari yang Anda uji.`,
    );

  const serverStart = (cmd: string | null): void => {
    const proc = procfileWeb(snap.files.get('Procfile'), 'node');
    const final = proc ?? cmd;
    if (final && !commandProblem(final)) node.start = final;
    if (proc) a.hints.push('perintah start diambil dari Procfile');
  };
  const staticBuild = (
    framework: string,
    label: string,
    defaultDir: string,
    cfg?: string,
  ): void => {
    a.family = 'node-static';
    a.framework = framework;
    a.label = label;
    node.outDir = outDirFor(snap, defaultDir, cfg);
    a.staticDocRoot = node.outDir;
    if (!hasBuild)
      a.problems.push(
        'package.json tidak punya script "build", jadi proyek ini tidak bisa dibuild otomatis.',
      );
    a.warnings.push(
      'Hasil build dilayani sebagai situs statis. Bila aplikasi memakai routing sisi klien (React Router, Vue Router), membuka alamat selain beranda langsung (atau refresh) akan 404; atur ke mode hash-router atau minta dukungan SPA fallback.',
    );
  };
  const serverApp = (
    framework: string,
    label: string,
    start: string | null,
    needBuild: boolean,
  ): void => {
    a.family = 'node-server';
    a.framework = framework;
    a.label = label;
    serverStart(start);
    if (needBuild && !hasBuild)
      a.problems.push('Framework ini butuh build, tetapi package.json tidak punya script "build".');
    if (!node.start)
      a.problems.push(
        'Perintah menjalankan aplikasi tidak bisa ditentukan otomatis. Tambahkan script "start" di package.json, atau buat lewat tab Proyek Node.js secara manual.',
      );
  };

  if (has('next')) {
    const cfg = ['next.config.js', 'next.config.mjs', 'next.config.ts']
      .map((f) => snap.files.get(f))
      .find(Boolean);
    if (cfg && /output\s*:\s*['"]export['"]/.test(cfg)) {
      staticBuild('nextjs-export', `${withVer('Next.js', major('next'))} (ekspor statis)`, 'out');
    } else {
      serverApp(
        'nextjs',
        withVer('Next.js', major('next')),
        hasStartScript ? 'npm run start' : 'node_modules/.bin/next start',
        true,
      );
    }
  } else if (has('nuxt') || has('nuxt3')) {
    const nuxt3 = Number(major('nuxt') || '3') >= 3 || has('nuxt3');
    serverApp(
      'nuxt',
      `Nuxt ${nuxt3 ? 3 : 2}`,
      nuxt3 ? 'node .output/server/index.mjs' : hasStartScript ? 'npm run start' : null,
      true,
    );
  } else if (has('@nestjs/core')) {
    serverApp(
      'nestjs',
      'NestJS',
      str(scripts['start:prod']) ? 'npm run start:prod' : 'node dist/main',
      true,
    );
  } else if (has('@remix-run/serve') || has('@remix-run/node')) {
    serverApp('remix', 'Remix', hasStartScript ? 'npm run start' : null, true);
  } else if (has('@sveltejs/kit')) {
    if (has('@sveltejs/adapter-static'))
      staticBuild('sveltekit-static', 'SvelteKit (statis)', 'build');
    else if (has('@sveltejs/adapter-node'))
      serverApp('sveltekit', 'SvelteKit (Node)', 'node build', true);
    else {
      a.family = 'node-server';
      a.framework = 'sveltekit';
      a.label = 'SvelteKit';
      a.problems.push(
        'SvelteKit memakai adapter-auto, yang tidak menghasilkan server untuk VM ini. Ganti ke @sveltejs/adapter-node (server) atau @sveltejs/adapter-static (statis), lalu coba lagi.',
      );
    }
  } else if (has('astro')) {
    if (has('@astrojs/node'))
      serverApp('astro-node', 'Astro (Node)', 'node dist/server/entry.mjs', true);
    else
      staticBuild(
        'astro',
        'Astro (statis)',
        'dist',
        snap.files.has('astro.config.mjs') ? 'astro.config.mjs' : undefined,
      );
  } else if (has('@angular/core') && has('@angular/cli')) {
    staticBuild(
      'angular',
      withVer('Angular', major('@angular/core')),
      angularOutDir(snap.files.get('angular.json')) ?? 'dist',
    );
  } else if (has('react-scripts')) {
    staticBuild('cra', 'React (Create React App)', 'build');
  } else if (has('@vue/cli-service')) {
    staticBuild('vue-cli', 'Vue CLI', 'dist');
  } else if (has('gatsby')) {
    staticBuild('gatsby', 'Gatsby', 'public');
  } else if (
    has('vite') &&
    !(has('express') || has('fastify') || has('koa') || has('hono') || has('@hapi/hapi'))
  ) {
    const cfg = ['vite.config.ts', 'vite.config.js', 'vite.config.mjs'].find((f) =>
      snap.files.has(f),
    );
    const flavor = has('react')
      ? 'React'
      : has('vue')
        ? 'Vue'
        : has('svelte')
          ? 'Svelte'
          : has('preact')
            ? 'Preact'
            : null;
    staticBuild('vite', `Vite${flavor ? ` + ${flavor}` : ''}`, 'dist', cfg);
  } else if (
    ['express', 'fastify', 'koa', 'hono', '@hapi/hapi', 'restify', 'socket.io', 'polka'].some(
      has,
    ) ||
    hasStartScript ||
    str(pkg.main)
  ) {
    const lib = [
      'express',
      'fastify',
      'koa',
      'hono',
      '@hapi/hapi',
      'restify',
      'socket.io',
      'polka',
    ].find(has);
    const entry = mainFile(str(pkg.main), snap);
    const start = hasStartScript ? 'npm run start' : entry ? `node ${entry}` : null;
    serverApp(
      lib ? lib.replace('@hapi/', '') : 'node',
      lib ? `Node.js (${lib.replace('@hapi/', '')})` : 'Aplikasi Node.js',
      start,
      false,
    );
  } else if (hasBuild && snap.markers.has('index.html')) {
    staticBuild('node-static', 'Proyek Node.js (build statis)', 'dist');
  } else {
    a.family = 'unknown';
    a.problems.push(
      'package.json ditemukan, tetapi bukan framework yang dikenali dan tidak ada script "start". Tambahkan script "start" atau pakai tab Proyek Node.js secara manual.',
    );
  }

  if (a.family === 'node-server') {
    a.warnings.push(
      'Aplikasi harus mendengarkan port dari variabel lingkungan PORT (mis. process.env.PORT); panel mengatur PORT otomatis dan menyalurkan domain ke port itu.',
    );
  }
  if (native.length)
    a.hints.push(`dependensi native (${native.join(', ')}), build-essential ikut dipasang`);
  a.env = parseEnvExample(
    snap.files.get('.env.example') ??
      snap.files.get('.env.sample') ??
      snap.files.get('.env.template'),
  );
}

// ---------------------------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------------------------

const SYSTEM_LIBS: Record<string, string[]> = {
  psycopg2: ['libpq-dev', 'build-essential'],
  mysqlclient: ['default-libmysqlclient-dev', 'pkg-config', 'build-essential'],
  uwsgi: ['build-essential'],
  pycairo: ['libcairo2-dev', 'pkg-config', 'build-essential'],
  'python-ldap': ['libldap2-dev', 'libsasl2-dev', 'build-essential'],
};

/** Nama paket dari requirements.txt (huruf kecil, `_`->`-`), tanpa versi/ekstra/opsi. */
export function requirementNames(text: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of (text ?? '').split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (
      !line ||
      line.startsWith('#') ||
      line.startsWith('-') ||
      /^(git\+|https?:|\.|\/)/.test(line)
    )
      continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line);
    if (m) out.add(m[1]!.toLowerCase().replaceAll('_', '-').replaceAll('.', '-'));
  }
  return out;
}

function pyprojectNames(text: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  // dependencies = ["flask>=2", "gunicorn"]  (PEP 621)  atau [tool.poetry.dependencies] flask = "^2"
  const m = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(text);
  for (const q of m?.[1]?.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)/g) ?? [])
    out.add(q[1]!.toLowerCase().replaceAll('_', '-'));
  const poetry = /\[tool\.poetry\.dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  for (const q of poetry?.[1]?.matchAll(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm) ?? [])
    out.add(q[1]!.toLowerCase().replaceAll('_', '-'));
  return out;
}

function analyzePython(snap: Snapshot, a: Analysis): void {
  const reqText = snap.files.get('requirements.txt');
  const hasReq = reqText !== undefined;
  const hasPyproject = snap.files.has('pyproject.toml');
  const names = hasReq
    ? requirementNames(reqText)
    : pyprojectNames(snap.files.get('pyproject.toml'));
  const has = (n: string) => names.has(n);

  a.family = 'python';
  a.hints.push(
    hasReq
      ? 'requirements.txt ditemukan'
      : hasPyproject
        ? 'pyproject.toml ditemukan'
        : 'berkas Python ditemukan',
  );
  if (!hasReq && !hasPyproject) {
    a.problems.push(
      snap.files.has('Pipfile')
        ? 'Proyek memakai Pipfile, yang belum didukung deploy otomatis. Sertakan requirements.txt (pipenv requirements > requirements.txt) lalu coba lagi.'
        : 'Tidak ada requirements.txt atau pyproject.toml, jadi dependensi tidak diketahui. Tambahkan requirements.txt.',
    );
  }

  const runtimeTxt = /python-(\d+\.\d+(?:\.\d+)?)/.exec(snap.files.get('runtime.txt') ?? '')?.[1];
  const pyver = (snap.files.get('.python-version') ?? '').trim();
  const requires = /requires-python\s*=\s*["']([^"']+)["']/.exec(
    snap.files.get('pyproject.toml') ?? '',
  )?.[1];
  const constraint =
    requires ??
    (runtimeTxt
      ? `==${runtimeTxt.split('.').slice(0, 2).join('.')}`
      : /^\d+\.\d+/.test(pyver)
        ? `==${pyver.split('.').slice(0, 2).join('.')}`
        : null);
  if (constraint) a.hints.push(`membutuhkan Python ${constraint}`);

  const systemPackages = [
    ...new Set(Object.entries(SYSTEM_LIBS).flatMap(([pkg, libs]) => (has(pkg) ? libs : []))),
  ];
  if (systemPackages.length)
    a.hints.push(`dependensi perlu kompilasi (${systemPackages.join(', ')})`);

  const entryFiles = [
    'app.py',
    'main.py',
    'wsgi.py',
    'asgi.py',
    'server.py',
    'run.py',
    'application.py',
    'app/__init__.py',
    'app/main.py',
    'src/main.py',
    'src/app.py',
    'api/main.py',
  ];
  const moduleOf = (f: string) =>
    f
      .replace(/\/__init__\.py$/, '')
      .replace(/\.py$/, '')
      .replaceAll('/', '.');
  let start: string | null = null;
  let shim: PythonInfo['shim'] = null;
  const extra: string[] = [];
  let django = false;
  let framework = 'python';
  let label = 'Aplikasi Python';

  if (snap.markers.has('manage.py') || snap.files.has('manage.py')) {
    const settings = /DJANGO_SETTINGS_MODULE['"]\s*,\s*['"]([\w.]+)['"]/.exec(
      snap.files.get('manage.py') ?? '',
    )?.[1];
    if (has('django') || settings) {
      django = true;
      framework = 'django';
      label = 'Django';
      let pkg = settings ? settings.split('.').slice(0, -1).join('.') : '';
      const wsgi =
        snap.wsgi
          .map((p) => p.replace(/^\.\//, ''))
          .find((p) => p === `${pkg.replaceAll('.', '/')}/wsgi.py`) ??
        snap.wsgi.map((p) => p.replace(/^\.\//, '')).find((p) => p.endsWith('/wsgi.py'));
      if (wsgi) pkg = wsgi.replace(/\/wsgi\.py$/, '').replaceAll('/', '.');
      if (SAFE_MODULE.test(pkg)) {
        start = `venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 ${pkg}.wsgi:application`;
        if (!has('gunicorn')) extra.push('gunicorn');
      } else
        a.problems.push('Modul WSGI Django tidak ditemukan (wsgi.py). Periksa struktur proyek.');
    }
  }
  if (!start) {
    for (const f of entryFiles) {
      const code = snap.files.get(f);
      if (!code) continue;
      const mod = moduleOf(f);
      if (!SAFE_MODULE.test(mod)) continue;
      const fast = /^(\w+)\s*=\s*FastAPI\s*\(/m.exec(code);
      const flask = /^(\w+)\s*=\s*Flask\s*\(/m.exec(code);
      const factory = /^def\s+create_app\s*\(/m.test(code);
      if (fast && SAFE_MODULE.test(fast[1]!)) {
        framework = 'fastapi';
        label = 'FastAPI';
        start = `venv/bin/uvicorn ${mod}:${fast[1]} --host 127.0.0.1 --port {PORT}`;
        if (!has('uvicorn')) extra.push('uvicorn');
        break;
      }
      if (flask && SAFE_MODULE.test(flask[1]!)) {
        framework = 'flask';
        label = 'Flask';
        start = `venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 ${mod}:${flask[1]}`;
        if (!has('gunicorn')) extra.push('gunicorn');
        break;
      }
      if (factory) {
        framework = 'flask';
        label = 'Flask (create_app)';
        shim = {
          file: 'panelvm_wsgi.py',
          content: `# Dibuat PanelVM: pembungkus WSGI untuk pola create_app().\nfrom ${mod} import create_app\n\napplication = create_app()\n`,
        };
        start = 'venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 panelvm_wsgi:application';
        if (!has('gunicorn')) extra.push('gunicorn');
        break;
      }
    }
  }
  if (!start && (has('fastapi') || has('flask'))) {
    a.problems.push(
      `${has('fastapi') ? 'FastAPI' : 'Flask'} ada di dependensi, tetapi objek aplikasinya (app = ${has('fastapi') ? 'FastAPI()' : 'Flask(__name__)'}) tidak ditemukan di app.py, main.py, wsgi.py, server.py, atau run.py.`,
    );
  }
  const proc = procfileWeb(snap.files.get('Procfile'), 'python');
  if (proc) {
    start = proc;
    shim = framework === 'flask' && shim && proc.includes('panelvm_wsgi') ? shim : null;
    a.hints.push('perintah start diambil dari Procfile');
    const first = proc.split(' ')[0]!.replace(/^venv\/bin\//, '');
    if (['gunicorn', 'uvicorn'].includes(first) && !has(first)) extra.push(first);
  }
  if (!start) {
    const script = ['main.py', 'app.py', 'server.py', 'run.py'].find((f) => snap.files.has(f));
    if (script) {
      start = `venv/bin/python ${script}`;
      a.warnings.push(
        `Framework web tidak dikenali; aplikasi dijalankan sebagai "python ${script}". Pastikan mendengarkan port dari variabel PORT.`,
      );
    } else if (!a.problems.length) {
      a.problems.push(
        'Tidak ada berkas utama (app.py, main.py, wsgi.py, server.py, run.py) dan tidak ada Procfile, jadi cara menjalankan aplikasi tidak diketahui.',
      );
    }
  }
  if (start && commandProblem(start)) {
    a.problems.push('Perintah menjalankan aplikasi yang terdeteksi tidak aman atau tidak valid.');
    start = null;
  }

  a.framework = framework;
  a.label = label;
  a.python = {
    constraint,
    install: hasReq ? 'requirements' : 'pyproject',
    start: start ?? '',
    shim,
    extraPackages: [...new Set(extra)],
    systemPackages,
    django,
  };
  if (django) {
    a.warnings.push(
      'Django: pastikan ALLOWED_HOSTS memuat domain Anda dan DEBUG=False. File statis (admin) tidak dilayani otomatis kecuali memakai WhiteNoise.',
    );
  }
  if (start && !django)
    a.warnings.push(
      'Aplikasi harus mendengarkan port dari panel; perintah start di atas sudah memakai port itu.',
    );
  a.env = parseEnvExample(
    snap.files.get('.env.example') ??
      snap.files.get('.env.sample') ??
      snap.files.get('.env.template'),
  );
}

// ---------------------------------------------------------------------------------------------
// Penentu jenis
// ---------------------------------------------------------------------------------------------

export function analyzeSnapshot(snap: Snapshot): Analysis {
  const a = emptyAnalysis();
  if (snap.entries.length === 0) {
    a.problems.push('Source code kosong. Periksa arsip atau repositori Anda.');
    return a;
  }
  const hasComposer = snap.files.has('composer.json');
  const hasPackage = snap.files.has('package.json');
  const hasPython =
    snap.files.has('requirements.txt') ||
    snap.files.has('pyproject.toml') ||
    snap.files.has('Pipfile') ||
    snap.files.has('manage.py');
  const phpApp =
    snap.markers.has('artisan') ||
    hasComposer ||
    snap.markers.has('wp-config.php') ||
    snap.markers.has('wp-config-sample.php') ||
    snap.markers.has('index.php') ||
    snap.markers.has('public/index.php');

  const pyText = `${snap.files.get('requirements.txt') ?? ''}\n${snap.files.get('pyproject.toml') ?? ''}`;
  const preferPython =
    hasPython &&
    (snap.files.has('manage.py') || /(^|\n)\s*["']?(django|flask|fastapi)\b/i.test(pyText));

  if (phpApp) {
    analyzePhp(snap, a);
  } else if (hasPackage && !preferPython) {
    analyzeNode(snap, a);
  } else if (hasPython) {
    analyzePython(snap, a);
    if (hasPackage)
      a.warnings.push(
        'Ada package.json juga; hanya bagian Python yang dideploy. Frontend terpisah perlu dideploy sendiri.',
      );
  } else if (snap.markers.has('index.html') || snap.markers.has('public/index.html')) {
    a.family = 'static';
    a.framework = 'static';
    a.label = 'Situs statis (HTML)';
    a.staticDocRoot = snap.markers.has('index.html') ? '.' : 'public';
    a.hints.push(
      snap.markers.has('index.html')
        ? 'index.html ditemukan di folder utama'
        : 'public/index.html ditemukan',
    );
  } else {
    a.problems.push(
      `Jenis proyek tidak dikenali. Folder utama berisi: ${snap.entries.slice(0, 12).join(', ')}${snap.entries.length > 12 ? ', ...' : ''}. Bila proyek ada di subfolder, arsipkan isi subfolder itu saja. Panel mengenali Laravel/PHP (composer.json, artisan, index.php), Node.js (package.json), Python (requirements.txt, pyproject.toml), dan situs statis (index.html).`,
    );
  }
  if (snap.markers.has('.git')) a.hints.push('folder .git tidak ikut disalin');
  return a;
}
