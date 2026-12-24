/**
 * Pembangun langkah pembaruan proyek. Murni (tanpa SSH): menghasilkan `Step` berupa argv tetap. Data dinamis (folder
 * proyek, versi PHP, nama unit, jalur yang dilindungi) sudah divalidasi regex ketat dan hanya masuk sebagai argumen
 * terpisah; tidak ada string pengguna yang dirangkai menjadi perintah shell.
 *
 * Prinsip pembaruan: hanya MENIMPA file proyek (tar tanpa menghapus yang lama), tidak menyentuh konfigurasi web
 * server, domain, port, unit systemd, .env, dan data aplikasi.
 */
import { inDir } from '../../ssh/shell.js';
import type { Step } from '../software/install.js';
import {
  phpIn,
  stepComposerInstall,
  stepEnvFromExample,
  stepKeyGenerate,
  stepMigrate,
  stepOptimize,
  stepOwner,
  stepReloadFpm,
  stepStorageLink,
  stepWritableDirs,
  stepWritePerms,
  syncDirs,
} from '../sites/deploy.js';
import { DOMAIN_RE, siteRoot } from '../sites/nginx.js';
import { WORKDIR_RE } from '../tasks/spec.js';
import { frontendBuildSteps, runAsWww, setupStep, staticBuildSteps } from './steps.js';
import { normalizeKeepPath, protectedPaths, type UpdateProject } from './update.js';

export interface UpdateSteps {
  /** Langkah utama, berurutan. */
  steps: Step[];
  /** Langkah pemulihan yang dijalankan (best effort) bila langkah utama gagal, mis. mematikan mode pemeliharaan. */
  recover: Step[];
}

const UNIT_RE = /^panelvm-app-[a-z][a-z0-9-]{1,30}\.service$/;
const PHP_VER_RE = /^[5-9]\.\d$/;

const excludesOf = (p: UpdateProject, fromGit: boolean, keep: string[]): string[] => {
  // Pemanggil sudah menormalkan; diperiksa lagi di sini karena nilainya menjadi argumen --exclude pada tar.
  for (const k of keep)
    if (normalizeKeepPath(k) !== k) throw new Error('Jalur yang dilindungi tidak valid');
  return [...new Set([...protectedPaths(p, fromGit), ...keep.map((k) => `./${k}`)])];
};

const syncStep = (src: string, root: string, excludes: string[]): Step => ({
  title: 'Timpa file proyek dengan versi baru',
  argv: syncDirs(src, root, excludes),
  timeoutMs: 15 * 60_000,
});

// --- Mode pemeliharaan Laravel -----------------------------------------------------------------

const MAINT_DIR = 'storage/framework';
const MAINT_MARK = `${MAINT_DIR}/.panel-update-down`;

/**
 * Nyalakan mode pemeliharaan hanya bila belum menyala (jangan menimpa keputusan pemilik situs), dan tandai bahwa
 * pembaruan ini yang menyalakannya supaya hanya pembaruan ini yang mematikannya.
 */
export const maintenanceDown = (root: string, v: string): Step => ({
  title: 'Nyalakan mode pemeliharaan sementara',
  argv: inDir(root, [
    'sh',
    '-c',
    `d=${MAINT_DIR}; [ -f artisan ] && [ -d "$d" ] || exit 0; [ -f "$d/down" ] && { echo "Situs sudah dalam mode pemeliharaan sebelumnya; dibiarkan seperti semula."; exit 0; }; if "php$1" artisan down --retry=60; then : > "$d/.panel-update-down"; fi`,
    'sh',
    v,
  ]),
  tolerateFail: true,
});

export const maintenanceUp = (root: string, v: string, tolerate: boolean): Step => ({
  title: 'Matikan mode pemeliharaan',
  argv: inDir(root, [
    'sh',
    '-c',
    `d=${MAINT_DIR}; [ -f "$d/.panel-update-down" ] || exit 0; "php$1" artisan up || rm -f "$d/down"; rm -f "${MAINT_MARK}"`,
    'sh',
    v,
  ]),
  ...(tolerate ? { tolerateFail: true } : {}),
});

// --- Situs (Laravel, PHP, statis) --------------------------------------------------------------

export interface SiteUpdateInput {
  project: UpdateProject;
  sourceDir: string;
  /** Jalur tambahan yang dilindungi pengguna (sudah dinormalkan, relatif). */
  keep: string[];
  composer: boolean;
  sqlite: boolean;
  migrate: boolean;
  optimize: boolean;
  buildFrontend: boolean;
  /** Situs statis dari proyek Node: perintah build. */
  nodeStatic: { outDir: string; hasBuild: boolean; install: string } | null;
}

export function siteUpdateSteps(i: SiteUpdateInput): UpdateSteps {
  const p = i.project;
  if (p.kind !== 'site' || !DOMAIN_RE.test(p.name) || p.root !== siteRoot(p.name))
    throw new Error('Proyek situs tidak valid');
  const root = p.root;
  const sync = syncStep(i.sourceDir, root, excludesOf(p, false, i.keep));

  if (p.family === 'static') {
    return {
      steps: [
        sync,
        ...(i.nodeStatic
          ? staticBuildSteps({
              domain: p.name,
              outDir: i.nodeStatic.outDir,
              hasBuild: i.nodeStatic.hasBuild,
              install: i.nodeStatic.install,
            })
          : [stepOwner(root)]),
      ],
      recover: [],
    };
  }

  const v = p.phpVersion;
  if (!v || !PHP_VER_RE.test(v)) throw new Error('Versi PHP situs tidak valid');

  if (p.family === 'php') {
    return {
      steps: [
        sync,
        ...(i.composer ? [stepComposerInstall(root, v)] : []),
        ...(i.buildFrontend ? frontendBuildSteps(root) : []),
        stepOwner(root),
        stepReloadFpm(v),
      ],
      recover: [],
    };
  }

  // Laravel: pemeliharaan -> timpa -> composer -> build -> artisan -> hidupkan lagi -> izin -> muat ulang.
  const steps: Step[] = [
    maintenanceDown(root, v),
    sync,
    stepWritableDirs(root),
    stepEnvFromExample(root),
    {
      title: 'Batasi izin berkas .env',
      argv: inDir(root, ['sh', '-c', '[ -f .env ] && chmod 640 .env || true']),
      tolerateFail: true,
    },
  ];
  if (i.composer) steps.push(stepComposerInstall(root, v));
  if (i.buildFrontend) steps.push(...frontendBuildSteps(root));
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
  // Cache lama dibersihkan SEBELUM migrasi: konfigurasi lama yang ter-cache bisa membuat migrasi membaca pengaturan usang.
  steps.push({
    title: 'Bersihkan cache lama (config, route, view)',
    argv: phpIn(root, v, ['artisan', 'optimize:clear']),
    tolerateFail: true,
  });
  if (i.migrate) steps.push(stepMigrate(root, v));
  if (i.optimize) steps.push(stepOptimize(root, v));
  steps.push(
    {
      title: 'Beri tahu worker antrean agar memuat kode baru',
      argv: phpIn(root, v, ['artisan', 'queue:restart']),
      tolerateFail: true,
    },
    maintenanceUp(root, v, false),
    stepOwner(root),
    stepWritePerms(root),
    stepReloadFpm(v),
  );
  return { steps, recover: [maintenanceUp(root, v, true)] };
}

// --- Aplikasi Node.js / Python -----------------------------------------------------------------

export interface AppUpdateInput {
  project: UpdateProject;
  sourceDir: string;
  /** Source dari Git: folder .git diganti dengan yang baru supaya "Pasang ulang" (git pull) tetap jalan. */
  fromGit: boolean;
  keep: string[];
  /** Perintah setup (pasang dependensi, build), sudah divalidasi `commandProblem`. */
  setup: string[];
  /** Python: pastikan virtualenv ada. */
  venv: boolean;
}

export function appUpdateSteps(i: AppUpdateInput): UpdateSteps {
  const p = i.project;
  if (p.kind !== 'app' || !WORKDIR_RE.test(p.root) || !p.unit || !UNIT_RE.test(p.unit))
    throw new Error('Proyek aplikasi tidak valid');
  const root = p.root;
  const unit = p.unit;
  const steps: Step[] = [];
  if (i.fromGit)
    steps.push({
      title: 'Hapus riwayat Git lama (diganti yang baru)',
      argv: ['rm', '-rf', '--', `${root}/.git`],
    });
  steps.push(
    syncStep(i.sourceDir, root, excludesOf(p, i.fromGit, i.keep)),
    { title: 'Siapkan folder home proyek', argv: ['mkdir', '-p', '--', `${root}/.home`] },
    {
      title: 'Atur pemilik file ke www-data',
      argv: ['chown', '-R', 'www-data:www-data', '--', root],
      timeoutMs: 5 * 60_000,
    },
  );
  if (i.venv)
    steps.push(
      runAsWww(root, 'Pastikan virtualenv Python ada', [
        'sh',
        '-c',
        '[ -x venv/bin/python ] || exec python3 -m venv venv',
      ]),
    );
  for (const cmd of i.setup) steps.push(setupStep(root, cmd));
  steps.push(
    { title: 'Mulai ulang aplikasi', argv: ['systemctl', 'restart', '--', unit] },
    {
      title: 'Periksa aplikasi berjalan',
      // Beri waktu start; bila mati/restart-loop, tampilkan 30 baris log terakhir sebagai penyebab.
      argv: [
        'sh',
        '-c',
        'sleep 4; systemctl is-active --quiet "$1" || { echo "Aplikasi tidak berjalan setelah dimulai ulang. Log terakhir:" >&2; journalctl -u "$1" -n 30 --no-pager 2>&1 >&2; exit 1; }',
        'sh',
        unit,
      ],
    },
  );
  return { steps, recover: [] };
}
