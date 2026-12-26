/**
 * Perbarui proyek yang sudah di-deploy (Deploy Otomatis > "Perbarui"): unggah arsip baru atau tarik ulang dari Git,
 * lalu panel menimpa file proyek dengan versi baru TANPA menyentuh konfigurasi web server, domain, port, unit systemd,
 * maupun data milik aplikasi (.env, storage, database SQLite, dan berkas yang dilindungi pengguna).
 *
 * Berkas ini murni (tanpa SSH/DB): kecocokan jenis proyek, validasi daftar "lindungi berkas", rencana pembaruan dari
 * hasil analisis + kondisi VM, dan skrip pembaca-saja yang dijalankan di VM (saran berkas yang dilindungi, variabel
 * baru di .env.example). Langkah eksekusinya ada di update-steps.ts.
 */
import { DOC_ROOT_RE } from '../sites/nginx.js';
import { commandProblem } from '../tasks/spec.js';
import type { Analysis } from './detect.js';
import { planDeploy, type Choices, type DeployPlan, type VmState } from './plan.js';
import { appSetupCommands } from './steps.js';

export type ProjectFamily = 'laravel' | 'php' | 'static' | 'node' | 'python';

export const FAMILY_LABEL: Record<ProjectFamily, string> = {
  laravel: 'Laravel',
  php: 'PHP',
  static: 'Situs statis',
  node: 'Aplikasi Node.js',
  python: 'Aplikasi Python',
};

/** Proyek terdaftar di panel (baris situs atau aplikasi Node/Python) dalam bentuk yang dipakai logika pembaruan. */
export interface UpdateProject {
  kind: 'site' | 'app';
  id: string;
  ref: string;
  family: ProjectFamily;
  /** Domain (situs) atau nama (aplikasi). */
  name: string;
  domain: string | null;
  /** Folder proyek di VM. */
  root: string;
  phpVersion: string | null;
  webServer: 'nginx' | 'apache' | null;
  /** Folder dokumen efektif situs (relatif; "." = folder utama); null untuk aplikasi. */
  docRootRel: string | null;
  /** Aplikasi: perintah menjalankan dan perintah setup yang tersimpan, serta nama unit systemd. */
  command: string | null;
  setup: string[];
  unit: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  /** Jalur yang dilindungi pengguna pada pembaruan sebelumnya. */
  keep: string[];
  /** Berkas .env (path absolut di VM) bila ada. */
  envPath: string | null;
}

// ---------------------------------------------------------------------------------------------
// Referensi proyek: "site-<uuid>" atau "app-<uuid>"
// ---------------------------------------------------------------------------------------------

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const PROJECT_REF_RE = new RegExp(`^(site|app)-(${UUID})$`);

export const projectRef = (kind: 'site' | 'app', id: string): string => `${kind}-${id}`;

export function parseProjectRef(ref: string): { kind: 'site' | 'app'; id: string } | null {
  const m = PROJECT_REF_RE.exec(ref);
  return m ? { kind: m[1] as 'site' | 'app', id: m[2]! } : null;
}

// ---------------------------------------------------------------------------------------------
// Kecocokan source baru dengan proyek yang diperbarui
// ---------------------------------------------------------------------------------------------

/** Jenis proyek hasil analisis dalam istilah proyek terdaftar; null bila tidak dikenali. */
export function detectedFamily(a: Analysis): ProjectFamily | null {
  switch (a.family) {
    case 'php':
      return a.php?.siteKind === 'laravel' ? 'laravel' : 'php';
    case 'static':
    case 'node-static':
      return 'static';
    case 'node-server':
      return 'node';
    case 'python':
      return 'python';
    default:
      return null;
  }
}

const docRootOf = (rel: string | null | undefined): string =>
  !rel || rel === '.' || !DOC_ROOT_RE.test(rel) ? '.' : rel;

export interface Match {
  problems: string[];
  warnings: string[];
}

/**
 * Pembaruan hanya boleh menimpa proyek dengan source yang jenisnya sama. Ini mencegah kesalahan paling mahal:
 * mengunggah arsip proyek lain sehingga situs yang sedang berjalan tertimpa file yang salah.
 */
export function matchProject(p: UpdateProject, a: Analysis): Match {
  const problems: string[] = [];
  const warnings: string[] = [];
  const found = detectedFamily(a);
  // Source tidak dikenali dijelaskan oleh `a.problems` (ikut menjadi penghalang lewat rencana dependensi).
  if (found === null) return { problems, warnings };
  if (found !== p.family) {
    problems.push(
      `Source ini terdeteksi sebagai ${a.label}, tetapi ${p.name} adalah proyek ${FAMILY_LABEL[p.family]}. Pembaruan ditolak supaya proyek yang sedang berjalan tidak tertimpa file proyek lain. Periksa arsip atau repositori yang dipilih. Untuk mengganti jenis proyek, buat proyek baru lewat Deploy Otomatis.`,
    );
    return { problems, warnings };
  }
  if (p.kind === 'site' && p.family === 'static') {
    const want = docRootOf(a.staticDocRoot);
    const have = docRootOf(p.docRootRel);
    if (want !== have) {
      const msg = `Folder dokumen situs ini adalah "${have}", sedangkan source baru menaruh halamannya di "${want}".`;
      if (a.family === 'node-static')
        problems.push(
          `${msg} Hasil build akan keluar di folder yang tidak dilayani web server. Ubah folder dokumen lewat Situs Web, menu Kelola, Folder dokumen, lalu ulangi pembaruan.`,
        );
      else
        warnings.push(
          `${msg} Pembaruan tidak mengubah folder dokumen; bila halaman tidak muncul setelah ini, ubah lewat Situs Web, menu Kelola, Folder dokumen.`,
        );
    }
  }
  if (p.kind === 'site' && p.family === 'php' && a.php?.docRoot) {
    const want = docRootOf(a.php.docRoot);
    const have = docRootOf(p.docRootRel);
    if (want !== have)
      warnings.push(
        `Folder dokumen situs ini adalah "${have}", sedangkan source baru menyarankan "${want}". Pembaruan tidak mengubah folder dokumen; ubah lewat Situs Web, menu Kelola, Folder dokumen bila perlu.`,
      );
  }
  return { problems, warnings };
}

// ---------------------------------------------------------------------------------------------
// "Lindungi berkas": jalur yang tidak boleh ditimpa
// ---------------------------------------------------------------------------------------------

export const KEEP_MAX = 40;
const KEEP_SEGMENT_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/;

/**
 * Normalkan satu jalur yang dilindungi: relatif terhadap folder proyek, tanpa "./" di awal dan "/" di akhir, hanya
 * karakter aman (tanpa wildcard, spasi, atau ".."), maksimal 6 tingkat. Null bila tidak valid. Hasilnya dipakai
 * sebagai `--exclude=./<jalur>` pada tar (argumen terpisah, tanpa shell).
 */
export function normalizeKeepPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const p = raw
    .trim()
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  if (p === '' || p.length > 200) return null;
  const segs = p.split('/');
  if (segs.length > 6) return null;
  for (const s of segs) {
    if (!KEEP_SEGMENT_RE.test(s) || /^\.+$/.test(s)) return null;
  }
  // .git dipegang panel sendiri (sumber Git); melindunginya akan merusak "Pasang ulang".
  if (segs[0] === '.git') return null;
  return segs.join('/');
}

/** Normalkan daftar dari pengguna: duplikat dibuang; yang tidak valid dilaporkan terpisah. */
export function normalizeKeepList(list: string[]): { keep: string[]; invalid: string[] } {
  const keep: string[] = [];
  const invalid: string[] = [];
  for (const raw of list) {
    const n = normalizeKeepPath(raw);
    if (n === null) invalid.push(String(raw).slice(0, 60));
    else if (!keep.includes(n)) keep.push(n);
  }
  return { keep, invalid };
}

/** Daftar tersimpan di DB (JSON) -> larik jalur valid; data rusak diabaikan. */
export function parseKeepJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v)
      ? normalizeKeepList(v.filter((x): x is string => typeof x === 'string')).keep.slice(
          0,
          KEEP_MAX,
        )
      : [];
  } catch {
    return [];
  }
}

export const serializeKeep = (keep: string[]): string | null =>
  keep.length ? JSON.stringify(keep) : null;

/**
 * Jalur yang SELALU dilindungi panel menurut jenis proyek (ditampilkan ke pengguna supaya jelas apa yang aman).
 * Bentuknya sama dengan argumen tar (`./...`); `.git` dan folder dependensi ikut karena dipasang ulang di VM.
 */
export function protectedPaths(p: UpdateProject, fromGit: boolean): string[] {
  switch (p.family) {
    case 'laravel':
      return [
        './.git',
        './.env',
        './node_modules',
        './storage',
        './public/storage',
        './database/*.sqlite',
        './database/*.sqlite3',
      ];
    case 'php':
      return ['./.git', './.env', './node_modules', './wp-config.php', './wp-content/uploads'];
    case 'static':
      return ['./.git', './.env', './node_modules'];
    default:
      return [
        ...(fromGit ? [] : ['./.git']),
        './.env',
        './node_modules',
        './venv',
        './.venv',
        './__pycache__',
      ];
  }
}

/** Bagian dari jalur terlindungi yang berarti bagi pengguna (bukan folder dependensi/riwayat). */
export function protectedForUser(p: UpdateProject): string[] {
  return protectedPaths(p, false)
    .filter((x) => !['./.git', './node_modules', './venv', './.venv', './__pycache__'].includes(x))
    .map((x) => x.slice(2) + (['./storage', './wp-content/uploads'].includes(x) ? '/' : ''));
}

// ---------------------------------------------------------------------------------------------
// Skrip pembaca-saja di VM (statis; jalur lewat parameter posisi, bukan interpolasi)
// ---------------------------------------------------------------------------------------------

/**
 * Saran berkas yang sebaiknya dilindungi: berkas yang namanya lazim berisi pengaturan koneksi atau data (koneksi.php,
 * config.php, *.sqlite, data.json, ...) dan ADA di folder proyek di VM sekaligus di source baru, yaitu berkas yang
 * akan tertimpa. $1 = folder proyek di VM, $2 = folder source baru. Keluaran: satu jalur relatif per baris.
 */
export const KEEP_SUGGEST_SCRIPT = [
  'live="$1"; new="$2"',
  '[ -d "$live" ] && [ -d "$new" ] || exit 0',
  'cd "$live" || exit 0',
  'find . -maxdepth 4 \\( -path ./vendor -o -path ./node_modules -o -path ./.git -o -path ./storage -o -path ./venv -o -path ./.venv -o -path ./wp-includes -o -path ./wp-admin -o -path ./wp-content \\) -prune -o -type f \\(' +
    ' -iname "konek*.php" -o -iname "conn.php" -o -iname "connect*.php" -o -iname "connection*.php"' +
    ' -o -iname "config.php" -o -iname "config.inc.php" -o -iname "configuration.php"' +
    ' -o -iname "database.php" -o -iname "db.php" -o -iname "db_*.php" -o -iname "dbconfig*.php" -o -iname "dbconnect*.php"' +
    ' -o -iname "setting.php" -o -iname "settings.php" -o -iname "wp-config.php"' +
    ' -o -iname "*.sqlite" -o -iname "*.sqlite3" -o -iname "*.db"' +
    ' -o -iname "data.json" -o -iname "config.json" -o -iname "settings.json"' +
    ' \\) -print 2>/dev/null | head -n 200 | while IFS= read -r f; do [ -f "$new/$f" ] && printf "%s\\n" "${f#./}"; done | head -n 40',
].join('\n');

/** Hanya jalur yang lolos validasi yang diterima dari keluaran skrip. */
export function parseKeepSuggestions(out: string): string[] {
  const seen: string[] = [];
  for (const line of out.split('\n')) {
    const n = normalizeKeepPath(line);
    if (n && !seen.includes(n)) seen.push(n);
  }
  return seen.slice(0, KEEP_MAX);
}

/**
 * Nama variabel yang ada di .env.example source baru tetapi belum ada di .env yang sedang dipakai (HANYA nama, tidak
 * pernah nilainya). $1 = .env.example baru, $2 = .env di VM.
 */
export const ENV_DIFF_SCRIPT = [
  '[ -f "$1" ] && [ -f "$2" ] || exit 0',
  `awk '
function key(l,   k) {
  if (l !~ /^[ \\t]*(export[ \\t]+)?[A-Za-z_][A-Za-z0-9_]*=/) return ""
  k = l; sub(/^[ \\t]*(export[ \\t]+)?/, "", k); sub(/=.*$/, "", k); return k
}
NR == FNR { k = key($0); if (k != "") have[k] = 1; next }
{ k = key($0); if (k != "" && !(k in have) && !(k in seen)) { seen[k] = 1; print k } }
' "$2" "$1" | head -n 40`,
].join('\n');

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export function parseEnvDiff(out: string): string[] {
  return [
    ...new Set(
      out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => ENV_NAME_RE.test(l)),
    ),
  ].slice(0, 40);
}

// ---------------------------------------------------------------------------------------------
// Rencana pembaruan
// ---------------------------------------------------------------------------------------------

export interface UpdateOptions {
  migrate?: boolean;
  optimize?: boolean;
  buildFrontend?: boolean;
}

export interface UpdatePlan {
  /** Rencana dependensi (untuk `installSteps`); entri web server dibuang karena pembaruan tidak menyentuhnya. */
  deploy: DeployPlan;
  deps: DeployPlan['deps'];
  blockers: string[];
  warnings: string[];
  chosen: {
    phpVersion: string | null;
    migrate: boolean;
    optimize: boolean;
    buildFrontend: boolean;
  };
  /** Aplikasi: perintah setup yang akan dijalankan (tersimpan, atau hasil analisis bila belum ada). */
  setup: string[];
  /** Urutan langkah dalam bahasa manusia untuk ditampilkan sebelum menjalankan. */
  steps: string[];
}

const WEB_ITEMS = new Set(['nginx', 'apache']);
const WEB_DEP_IDS = new Set(['nginx', 'apache', 'webserver']);

/**
 * Rencana pembaruan: kecocokan jenis, dependensi (memakai perencana Deploy Otomatis, dengan versi PHP, web server, dan
 * domain proyek yang sudah ada), dan pilihan pasca-salin. Tidak membuat database, tidak menyentuh web server.
 */
export function planUpdate(
  project: UpdateProject,
  a: Analysis,
  state: VmState,
  o: UpdateOptions,
  canSoftware: boolean,
  keepCount = 0,
): UpdatePlan {
  const match = matchProject(project, a);
  const choices: Choices = {
    domain: project.domain,
    ...(project.phpVersion ? { phpVersion: project.phpVersion } : {}),
    ...(project.webServer ? { webServer: project.webServer } : {}),
    // Hanya agar perencana tidak menulis peringatan "database tidak dibuat"; pembaruan tidak pernah membuat database.
    createDb: true,
    // Data awal hanya diisi saat deploy pertama; mengulanginya saat pembaruan bisa menggandakan data.
    seed: false,
    ...(o.buildFrontend !== undefined ? { buildFrontend: o.buildFrontend } : {}),
  };
  const base = planDeploy(a, state, choices);
  const installs = base.installs.filter((i) => !WEB_ITEMS.has(i.item));
  const deps = base.deps.filter((d) => !WEB_DEP_IDS.has(d.id));
  const deploy: DeployPlan = { ...base, installs, deps };
  const blockers = [...match.problems, ...base.blockers];
  const warnings = [...match.warnings, ...base.warnings];

  const laravel = project.family === 'laravel' && a.php?.siteKind === 'laravel';
  const chosen = {
    phpVersion: base.chosen.phpVersion,
    migrate: laravel ? (o.migrate ?? true) : false,
    optimize: laravel ? (o.optimize ?? true) : false,
    buildFrontend: base.chosen.buildFrontend,
  };

  // Versi PHP situs tidak diubah oleh pembaruan: source baru harus bisa berjalan di versi yang sedang dipakai.
  if (a.family === 'php' && a.php && match.problems.length === 0) {
    const have = project.phpVersion;
    if (!have)
      blockers.push(
        'Versi PHP situs ini tidak tercatat di panel, jadi pembaruan tidak bisa memastikan source baru cocok. Atur versi PHP lewat Situs Web, menu Kelola, Versi PHP, lalu ulangi.',
      );
    else if (base.chosen.phpVersion !== null && base.chosen.phpVersion !== have)
      blockers.push(
        `Source baru membutuhkan PHP ${a.php.constraints.join(' dan ') || a.php.compatible.join(', ')}, sedangkan situs ini memakai PHP ${have}. Pembaruan tidak mengubah versi PHP situs. Ganti versi PHP lewat Situs Web, menu Kelola, Versi PHP, lalu ulangi pembaruan.`,
      );
    else if (base.chosen.phpVersion !== null) chosen.phpVersion = have;
  }

  // Web server milik proyek tidak diubah; hanya beri tahu bila ternyata tidak terpasang.
  const ws = project.webServer ?? (project.kind === 'app' && project.domain ? 'nginx' : null);
  if (ws) {
    const it = state.status.items.find((i) => i.id === ws);
    if (it && !it.installed)
      warnings.push(
        `${ws === 'nginx' ? 'Nginx' : 'Apache'} yang dipakai proyek ini tidak terdeteksi di VM. Pembaruan tetap menyalin file, tetapi situs belum bisa dibuka sebelum web server dipasang.`,
      );
  }

  if ((installs.length > 0 || base.aptExtras.length > 0) && !canSoftware)
    blockers.push(
      'Pembaruan ini perlu memasang dependensi baru di VM, tetapi modul Aplikasi tidak aktif untuk akun/VM ini. Minta admin mengaktifkannya atau memasang dependensinya secara manual.',
    );

  // Aplikasi: perintah setup tersimpan dipakai apa adanya (bisa disesuaikan pengguna di tab Proyek).
  let setup: string[] = [];
  if (project.family === 'node' || project.family === 'python') {
    const detected = a.node?.start ?? a.python?.start ?? null;
    setup = project.setup.length > 0 ? project.setup : appSetupCommands(a);
    // Perintah tersimpan bisa berasal dari source lama. Paket yang sudah jadi tidak punya script build,
    // dan "npm run build" akan menggagalkan pembaruan. Yang tersimpan di database tidak diubah.
    if (a.node && !a.node.hasBuild && setup.includes('npm run build')) {
      setup = setup.filter((c) => c !== 'npm run build');
      warnings.push(
        'Versi baru tidak punya script "build" di package.json (biasanya karena paketnya sudah jadi), jadi langkah npm run build dilewati.',
      );
    }
    for (const cmd of setup) {
      const pr = commandProblem(cmd);
      if (pr) blockers.push(`Perintah setup "${cmd.slice(0, 60)}" tidak valid: ${pr}`);
    }
    if (detected && project.command && detected !== project.command)
      warnings.push(
        `Perintah menjalankan yang tersimpan (${project.command}) berbeda dengan yang disarankan source baru (${detected}). Pembaruan tidak mengubah perintah ini; ubah lewat tab Proyek bila source baru memang memerlukannya.`,
      );
  }

  const steps =
    blockers.length > 0 && a.family === 'unknown'
      ? []
      : describeUpdate(project, a, deploy, chosen, setup, keepCount);
  return { deploy, deps, blockers, warnings, chosen, setup, steps };
}

function describeUpdate(
  p: UpdateProject,
  a: Analysis,
  plan: DeployPlan,
  chosen: UpdatePlan['chosen'],
  setup: string[],
  keepCount: number,
): string[] {
  const out: string[] = [];
  const todo = plan.deps.filter((d) => d.state === 'install');
  if (todo.length) out.push(`Memasang: ${todo.map((d) => d.label).join(', ')}.`);
  const kept = protectedForUser(p);
  const protect =
    `Tidak ditimpa: ${kept.join(', ') || 'data aplikasi'}` +
    (keepCount > 0 ? `, ditambah ${keepCount} berkas pilihan Anda.` : '.');
  if (p.family === 'laravel') {
    out.push(
      'Menyalakan mode pemeliharaan sebentar (pengunjung melihat halaman "sedang dipelihara").',
    );
    out.push(
      `Menimpa file proyek dengan versi baru. ${protect} File lama yang tidak ada di versi baru dibiarkan.`,
    );
    if (a.php?.composer) out.push('Menjalankan composer install (tanpa paket dev).');
    if (chosen.buildFrontend) out.push('Membuild aset frontend (npm ci, npm run build).');
    if (chosen.migrate) out.push('Menjalankan migrasi database.');
    out.push(
      chosen.optimize
        ? 'Membersihkan lalu membuat ulang cache konfigurasi, route, dan view.'
        : 'Membersihkan cache konfigurasi, route, dan view.',
    );
    out.push('Mematikan mode pemeliharaan dan memuat ulang PHP-FPM.');
  } else if (p.family === 'php') {
    out.push(
      `Menimpa file proyek dengan versi baru. ${protect} File lama yang tidak ada di versi baru dibiarkan.`,
    );
    if (a.php?.composer) out.push('Menjalankan composer install (tanpa paket dev).');
    if (chosen.buildFrontend) out.push('Membuild aset frontend (npm ci, npm run build).');
    out.push('Mengatur pemilik file dan memuat ulang PHP-FPM.');
  } else if (p.family === 'static') {
    out.push(
      `Menimpa file situs dengan versi baru. ${protect} File lama yang tidak ada di versi baru dibiarkan.`,
    );
    if (a.family === 'node-static') out.push('Memasang dependensi (npm) lalu npm run build.');
  } else {
    out.push(
      `Menimpa file proyek dengan versi baru. ${protect} File lama yang tidak ada di versi baru dibiarkan.`,
    );
    if (setup.length)
      out.push(`Menjalankan perintah setup tersimpan: ${setup.map((s) => `"${s}"`).join(', ')}.`);
    out.push('Memulai ulang layanan lalu memeriksa bahwa aplikasi berjalan.');
  }
  return out;
}
