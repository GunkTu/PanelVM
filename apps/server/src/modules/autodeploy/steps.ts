/**
 * Pembangun langkah deploy otomatis. Semuanya murni (tanpa SSH): menghasilkan daftar `Step` berupa argv tetap,
 * dengan data dinamis (domain, nama, versi PHP) yang sudah divalidasi regex ketat oleh pemanggil, atau dikirim lewat
 * stdin. Tidak ada perintah shell yang dirangkai dari input pengguna.
 *
 * Logika situs/aplikasi memakai ulang helper modul sites dan tasks (tanpa mengubahnya); apa yang terkunci di
 * dalam closure route lama (konfigurasi web server, pembuatan unit systemd) diulang di sini dalam bentuk langkah.
 */
import { inDir } from '../../ssh/shell.js';
import type { Step } from '../software/install.js';
import { APACHE_MODULES } from '../sites/apache.js';
import {
  stepComposerInstall,
  stepEnvFromExample,
  stepKeyGenerate,
  stepMigrate,
  stepSeed,
  stepOptimize,
  stepOwner,
  stepReloadFpm,
  stepStorageLink,
  stepWritableDirs,
  stepWritePerms,
  syncDirs,
} from '../sites/deploy.js';
import {
  confEnabled,
  DOMAIN_RE,
  docRoot,
  phpSocket,
  siteRoot,
  type SiteKind,
} from '../sites/nginx.js';
import { firewallCheckArgv } from '../sites/ports.js';
import { WEB_SERVERS, type WebServer } from '../sites/webserver.js';
import type { Analysis } from './detect.js';
import {
  appConfName,
  expandCommand,
  proxyConf,
  proxyConfPath,
  systemdUnit,
  unitName,
  unitPath,
  type Runtime,
} from '../tasks/spec.js';

/** Folder staging di VM (di luar folder situs). Nama berisi hex acak buatan panel. */
export const STAGE_RE = /^\/var\/www\/\.panel-autodeploy-[0-9a-f]{12}$/;
export const stageDirOf = (id: string): string => `/var/www/.panel-autodeploy-${id}`;

/**
 * Pengecualian saat menyalin source (tar --exclude, hanya dari daftar tetap ini). .env tidak disalin karena sering
 * berisi rahasia mesin pengembang; dependensi dipasang ulang di VM.
 */
export const PHP_EXCLUDES = ['./.git', './.env', './node_modules'];
export const APP_EXCLUDES = ['./.env', './node_modules', './venv', './.venv', './__pycache__'];

/** Jalankan argv sebagai www-data di folder proyek (HOME di dalam folder proyek). */
export function runAsWww(
  root: string,
  title: string,
  argv: string[],
  timeoutMs = 20 * 60_000,
): Step {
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
export const setupStep = (root: string, cmd: string): Step =>
  runAsWww(root, `Jalankan: ${cmd}`, expandCommand(cmd, null).split(' '));

// ---------------------------------------------------------------------------------------------
// Situs (PHP, Laravel, statis)
// ---------------------------------------------------------------------------------------------

export interface SiteInfraInput {
  domain: string;
  kind: SiteKind;
  phpVersion: string | null;
  server: WebServer;
  /** Folder dokumen relatif; null = bawaan menurut jenis situs. */
  docRootRel: string | null;
  /**
   * Jadikan situs utama Nginx (`default_server`): melayani permintaan yang Host-nya tidak cocok dengan domain mana pun
   * (mis. dibuka lewat IP VM), dan halaman bawaan "Welcome to nginx" dinonaktifkan. Hanya Nginx; diabaikan untuk Apache.
   */
  makeDefault?: boolean;
  /** Port akses tambahan (http://IP-VM:port); null/tidak ada = hanya port 80. */
  port?: number | null;
}

/** Halaman bawaan Nginx di Debian/Ubuntu: dinonaktifkan (symlink dilepas, berkasnya tetap) saat ada situs utama. */
export const NGINX_STOCK_ENABLED = '/etc/nginx/sites-enabled/default';
export const NGINX_STOCK_AVAILABLE = '/etc/nginx/sites-available/default';

/** Folder situs, konfigurasi web server (dengan rollback bila ditolak), dan pemilik file. */
export function siteInfraSteps(i: SiteInfraInput): Step[] {
  if (!DOMAIN_RE.test(i.domain)) throw new Error('Domain tidak valid');
  const ws = WEB_SERVERS[i.server];
  const asDefault = i.makeDefault === true && i.server === 'nginx';
  const root = siteRoot(i.domain);
  const steps: Step[] = [
    {
      title: 'Pastikan belum ada konfigurasi web server untuk domain ini',
      argv: [
        'sh',
        '-c',
        'test ! -e "$1" || { echo "Sudah ada konfigurasi web server untuk domain ini di VM (bukan dari panel). Hapus atau ganti nama dulu lewat File Manager." >&2; exit 1; }',
        'sh',
        ws.available(i.domain),
      ],
    },
  ];
  if (i.kind !== 'static' && i.phpVersion)
    steps.push({
      title: `Pastikan PHP-FPM ${i.phpVersion} berjalan`,
      argv: [
        'sh',
        '-c',
        'test -S "$1" || { echo "PHP-FPM belum berjalan (socket tidak ditemukan). Periksa layanan php-fpm di VM." >&2; exit 1; }',
        'sh',
        phpSocket(i.phpVersion),
      ],
    });
  steps.push({
    title: 'Siapkan folder situs',
    argv: ['mkdir', '-p', '--', root, docRoot(i.domain, i.kind, i.docRootRel)],
  });
  if (i.server === 'apache')
    steps.push({
      title: 'Aktifkan modul Apache yang dibutuhkan',
      argv: ['a2enmod', '-q', ...APACHE_MODULES],
    });
  steps.push(
    {
      title: `Tulis konfigurasi ${ws.title}`,
      argv: ['tee', '--', ws.available(i.domain)],
      stdin: ws.conf(i.domain, i.kind, i.phpVersion, i.docRootRel, asDefault, i.port),
      hideCommand: true,
    },
    {
      title: 'Aktifkan situs',
      argv: ['ln', '-sf', '--', ws.available(i.domain), ws.enabled(i.domain)],
    },
    asDefault
      ? {
          title: `Jadikan situs utama dan uji konfigurasi ${ws.title}`,
          // Halaman bawaan dilepas dulu (dua default_server di port yang sama ditolak Nginx), lalu uji. Bila ditolak:
          // konfigurasi baru dibuang dan halaman bawaan dipulihkan, jadi Nginx kembali persis seperti semula.
          argv: [
            'sh',
            '-c',
            'en="$1"; av="$2"; stk="$3"; stkav="$4"; shift 4; was=0; if [ -L "$stk" ]; then rm -f -- "$stk"; was=1; fi; if "$@"; then exit 0; fi; rm -f -- "$en" "$av"; if [ "$was" = 1 ]; then ln -sf -- "$stkav" "$stk"; fi; echo "Nginx menolak konfigurasi situs utama (kemungkinan sudah ada server default lain di VM). Hapus centang \\"Jadikan situs utama\\" lalu coba lagi." >&2; exit 1',
            'sh',
            ws.enabled(i.domain),
            ws.available(i.domain),
            NGINX_STOCK_ENABLED,
            NGINX_STOCK_AVAILABLE,
            ...ws.test,
          ],
        }
      : {
          title: `Uji konfigurasi ${ws.title}`,
          // Konfigurasi ditolak = batalkan (hapus) supaya web server lama tidak ikut rusak.
          argv: [
            'sh',
            '-c',
            'en="$1"; av="$2"; shift 2; "$@" || { rm -f -- "$en" "$av"; exit 1; }',
            'sh',
            ws.enabled(i.domain),
            ws.available(i.domain),
            ...ws.test,
          ],
        },
    { title: `Muat ulang ${ws.title}`, argv: ws.reload },
    { title: 'Atur pemilik folder situs', argv: ['chown', '-R', 'www-data:www-data', '--', root] },
  );
  if (i.port != null)
    steps.push({
      title: `Periksa firewall untuk port ${i.port}`,
      argv: firewallCheckArgv(i.port),
      tolerateFail: true,
    });
  return steps;
}

export interface SiteCopyInput {
  domain: string;
  sourceDir: string;
  /** Hanya Laravel: siapkan folder tulis dan .env dari contoh. */
  laravel: boolean;
}

/** Salin source ke folder situs. .env di source tidak disalin (rahasia dev); .env dibuat dari .env.example. */
export function siteCopySteps(i: SiteCopyInput): Step[] {
  const root = siteRoot(i.domain);
  const steps: Step[] = [
    {
      title: 'Salin source code ke folder situs',
      argv: syncDirs(i.sourceDir, root, PHP_EXCLUDES),
      timeoutMs: 15 * 60_000,
    },
  ];
  if (i.laravel) {
    steps.push(stepWritableDirs(root), stepEnvFromExample(root), {
      title: 'Batasi izin berkas .env',
      argv: inDir(root, ['sh', '-c', '[ -f .env ] && chmod 640 .env || true']),
      tolerateFail: true,
    });
  }
  return steps;
}

/** Tulis isi berkas lewat stdin (isi tidak masuk log) lalu atur pemilik/izin. */
export function writeFileSteps(path: string, content: string, mode: string, title: string): Step[] {
  return [
    { title, argv: ['tee', '--', path], stdin: content, hideCommand: true },
    { title: `Atur izin ${path.split('/').pop() ?? 'berkas'}`, argv: ['chmod', mode, '--', path] },
  ];
}

export interface PhpFinishInput {
  domain: string;
  kind: 'laravel' | 'php';
  phpVersion: string;
  composer: boolean;
  frontendBuild: boolean;
  sqlite: boolean;
  migrate: boolean;
  optimize: boolean;
  seed?: boolean;
  seedNeedsDev?: boolean;
  onSeedFail?: () => void;
}

/** Build aset frontend (Vite/Mix) sebagai www-data lalu bersihkan node_modules dan folder sementara. */
export function frontendBuildSteps(root: string): Step[] {
  return [
    stepOwner(root),
    { title: 'Siapkan folder home untuk build', argv: ['mkdir', '-p', '--', `${root}/.home`] },
    {
      title: 'Atur pemilik folder home',
      argv: ['chown', 'www-data:www-data', '--', `${root}/.home`],
    },
    runAsWww(root, 'Pasang dependensi frontend (npm)', [
      'sh',
      '-c',
      '[ -f package-lock.json ] && exec npm ci --no-audit --no-fund; exec npm install --no-audit --no-fund',
    ]),
    runAsWww(root, 'Build aset frontend: npm run build', ['npm', 'run', 'build']),
    {
      title: 'Hapus node_modules dan folder sementara build',
      argv: ['rm', '-rf', '--', `${root}/node_modules`, `${root}/.home`],
      tolerateFail: true,
    },
  ];
}

/**
 * Isi data awal. Gagalnya seed tidak menggagalkan deploy: situsnya sudah jadi dan seed bisa diulang lewat Artisan.
 * Bila faker hanya ada di require-dev, paket dev dipasang sementara lalu dilepas lagi.
 */
function seedSteps(root: string, v: string, needsDev: boolean, onFail?: () => void): Step[] {
  const seed: Step = {
    ...stepSeed(root, v),
    tolerateFail: true,
    failNote:
      'Data awal belum terisi. Situs tetap ter-deploy; perbaiki seeder lalu jalankan lewat Situs Web > menu situs > Artisan > db:seed.',
    ...(onFail ? { onFail } : {}),
  };
  if (!needsDev) return [seed];
  return [
    { ...stepComposerInstall(root, v, true), tolerateFail: true },
    seed,
    { ...stepComposerInstall(root, v), title: 'Lepas lagi paket dev' },
  ];
}

/** Composer, build frontend, artisan, izin file, dan muat ulang PHP-FPM, dalam urutan yang benar. */
export function phpFinishSteps(i: PhpFinishInput): Step[] {
  const root = siteRoot(i.domain);
  const v = i.phpVersion;
  const laravel = i.kind === 'laravel';
  const steps: Step[] = [];
  if (i.composer) steps.push(stepComposerInstall(root, v));
  if (i.frontendBuild) steps.push(...frontendBuildSteps(root));
  if (laravel) {
    steps.push(stepKeyGenerate(root, v), stepStorageLink(root, v));
    if (i.sqlite)
      steps.push({
        title: 'Siapkan berkas database SQLite',
        argv: inDir(root, [
          'sh',
          '-c',
          'mkdir -p database; [ -f database/database.sqlite ] || touch database/database.sqlite',
        ]),
      });
    if (i.migrate) steps.push(stepMigrate(root, v));
    if (i.seed) steps.push(...seedSteps(root, v, !!i.seedNeedsDev, i.onSeedFail));
    if (i.optimize) steps.push(stepOptimize(root, v));
  }
  steps.push(stepOwner(root));
  if (laravel) steps.push(stepWritePerms(root));
  steps.push(stepReloadFpm(v));
  return steps;
}

export interface StaticBuildInput {
  domain: string;
  /** Folder hasil build relatif (mis. dist). */
  outDir: string;
  hasBuild: boolean;
  install: string;
}

/** Situs statis dari proyek Node: pasang dependensi, build, cek index.html, bersihkan, atur pemilik. */
export function staticBuildSteps(i: StaticBuildInput): Step[] {
  const root = siteRoot(i.domain);
  const steps: Step[] = [
    stepOwner(root),
    { title: 'Siapkan folder home untuk build', argv: ['mkdir', '-p', '--', `${root}/.home`] },
    {
      title: 'Atur pemilik folder home',
      argv: ['chown', 'www-data:www-data', '--', `${root}/.home`],
    },
    setupStep(root, i.install),
  ];
  if (i.hasBuild) steps.push(setupStep(root, 'npm run build'));
  steps.push(
    {
      title: 'Periksa hasil build',
      argv: [
        'sh',
        '-c',
        'test -f "$1/index.html" || { echo "Folder hasil build tidak berisi index.html. Periksa konfigurasi build proyek (folder keluaran yang diharapkan: $2)." >&2; exit 1; }',
        'sh',
        `${root}/${i.outDir}`,
        i.outDir,
      ],
    },
    {
      title: 'Hapus node_modules dan folder sementara build',
      argv: ['rm', '-rf', '--', `${root}/node_modules`, `${root}/.home`],
      tolerateFail: true,
    },
    stepOwner(root),
  );
  return steps;
}

// ---------------------------------------------------------------------------------------------
// Aplikasi Node.js / Python (service systemd + reverse proxy Nginx)
// ---------------------------------------------------------------------------------------------

/**
 * Perintah setup aplikasi Node/Python hasil analisis: pasang dependensi (dan build bila ada). Disimpan di baris
 * proyek supaya "Pasang ulang" dan pembaruan memakai perintah yang sama.
 */
export function appSetupCommands(a: Analysis): string[] {
  const pipBase = 'venv/bin/pip install --no-input --disable-pip-version-check';
  if (a.family === 'node-server' && a.node)
    return [
      a.node.install === 'ci' ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund',
      ...(a.node.hasBuild ? ['npm run build'] : []),
    ];
  if (a.family === 'python' && a.python)
    return [
      a.python.install === 'requirements' ? `${pipBase} -r requirements.txt` : `${pipBase} .`,
      ...a.python.extraPackages.map((pkg) => `${pipBase} ${pkg}`),
    ];
  return [];
}

export interface AppInput {
  name: string;
  domain: string | null;
  root: string;
  runtime: Exclude<Runtime, 'other'>;
  command: string;
  port: number;
  sourceDir: string;
  /** Pertahankan folder .git (sumber dari Git) agar tombol "Pasang ulang" bisa menarik pembaruan. */
  keepGit: boolean;
  /** Perintah setup berurutan (disimpan juga di baris proyek untuk "Pasang ulang"). */
  setup: string[];
  /** Python: buat virtualenv sebelum setup. */
  venv: boolean;
  /** Isi berkas .env aplikasi (rahasia; hanya lewat stdin). Kosong = tidak ditulis. */
  envContent: string;
  shim: { file: string; content: string } | null;
  /** Port akses tambahan lewat Nginx (http://IP-VM:port); null/tidak ada = tidak dibuka. */
  publicPort?: number | null;
}

export function appSteps(i: AppInput): Step[] {
  const steps: Step[] = [
    { title: 'Siapkan folder proyek', argv: ['mkdir', '-p', '--', i.root] },
    {
      title: 'Salin source code ke folder proyek',
      argv: syncDirs(i.sourceDir, i.root, [...(i.keepGit ? [] : ['./.git']), ...APP_EXCLUDES]),
      timeoutMs: 15 * 60_000,
    },
    { title: 'Siapkan folder home proyek', argv: ['mkdir', '-p', '--', `${i.root}/.home`] },
  ];
  if (i.shim)
    steps.push({
      title: `Tulis ${i.shim.file} (pembungkus aplikasi)`,
      argv: ['tee', '--', `${i.root}/${i.shim.file}`],
      stdin: i.shim.content,
      hideCommand: true,
    });
  if (i.envContent)
    steps.push(
      ...writeFileSteps(`${i.root}/.env`, i.envContent, '600', 'Tulis variabel lingkungan ke .env'),
    );
  steps.push({
    title: 'Atur pemilik file ke www-data',
    argv: ['chown', '-R', 'www-data:www-data', '--', i.root],
    timeoutMs: 5 * 60_000,
  });
  if (i.venv)
    steps.push(
      runAsWww(i.root, `Buat virtualenv Python di ${i.root}/venv`, [
        'python3',
        '-m',
        'venv',
        'venv',
      ]),
    );
  for (const cmd of i.setup) steps.push(setupStep(i.root, cmd));
  const unit = unitName('app', i.name);
  steps.push(
    {
      title: 'Tulis unit systemd',
      argv: ['tee', '--', unitPath('app', i.name)],
      stdin: systemdUnit({
        kind: 'app',
        name: i.name,
        workdir: i.root,
        command: i.command,
        port: i.port,
        withEnvFile: true,
        envFile: '.env',
        nodeEnv: i.runtime === 'node',
      }),
      hideCommand: true,
    },
    { title: 'Muat ulang systemd', argv: ['systemctl', 'daemon-reload'] },
    { title: 'Jalankan aplikasi', argv: ['systemctl', 'enable', '--now', '--', unit] },
    {
      title: 'Periksa aplikasi berjalan',
      // Beri waktu start; bila mati/restart-loop, tampilkan 30 baris log terakhir sebagai penyebab.
      argv: [
        'sh',
        '-c',
        'sleep 4; systemctl is-active --quiet "$1" || { echo "Aplikasi tidak berjalan setelah dimulai. Log terakhir:" >&2; journalctl -u "$1" -n 30 --no-pager 2>&1 >&2; exit 1; }',
        'sh',
        unit,
      ],
    },
  );
  if (i.domain || i.publicPort != null) {
    const conf = appConfName(i.name, i.domain);
    steps.push(
      {
        title: 'Tulis konfigurasi Nginx (reverse proxy)',
        argv: ['tee', '--', proxyConfPath(conf)],
        stdin: proxyConf(i.domain, i.port, i.publicPort),
        hideCommand: true,
      },
      {
        title: 'Aktifkan situs',
        argv: ['ln', '-sf', '--', proxyConfPath(conf), confEnabled(conf)],
      },
      {
        title: 'Uji konfigurasi Nginx',
        argv: [
          'sh',
          '-c',
          'nginx -t || { rm -f "$1" "$2"; exit 1; }',
          'sh',
          confEnabled(conf),
          proxyConfPath(conf),
        ],
      },
      {
        title: 'Muat ulang Nginx',
        argv: ['sh', '-c', 'systemctl reload nginx 2>/dev/null || nginx -s reload'],
      },
    );
    if (i.publicPort != null)
      steps.push({
        title: `Periksa firewall untuk port ${i.publicPort}`,
        argv: firewallCheckArgv(i.publicPort),
        tolerateFail: true,
      });
  }
  return steps;
}

// ---------------------------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------------------------

/** Bersihkan staging lama (> 1 hari). Pola nama tetap, argv tetap. */
export const STALE_STAGE_ARGV = [
  'find',
  '/var/www',
  '-maxdepth',
  '1',
  '-name',
  '.panel-autodeploy-*',
  '-mmin',
  '+1440',
  '-exec',
  'rm',
  '-rf',
  '--',
  '{}',
  '+',
];
