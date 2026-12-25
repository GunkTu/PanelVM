/**
 * Perencana deploy otomatis: dari hasil analisis source (detect.ts) dan kondisi VM (software terpasang), tentukan
 * dependensi apa yang sudah ada, apa yang akan dipasang, apa yang menghalangi, dan pilihan bawaan.
 *
 * Fungsi di sini murni (tanpa SSH) supaya mudah diuji. Pengumpulan kondisi VM ada di `collectVmState`.
 */
import type { Client as SshClient } from 'ssh2';
import { execRemote, type ExecOptions } from '../../ssh/exec.js';
import { PHP_VERSION, type ItemId } from '../software/catalog.js';
import { LISTENING_ARGV, parseListening } from '../sites/ports.js';
import {
  aptInstall,
  aptUpdate,
  buildPlan,
  type InstallRequest,
  type Step,
} from '../software/install.js';
import { collectStatus, type OsInfo, type SoftwareStatus } from '../software/status.js';
import { INSTALLABLE_EXT, KNOWN_PHP_VERSIONS, PHP_PREFERENCE, type Analysis } from './detect.js';
import { pickVersion, satisfies } from './version.js';

export type WebServer = 'nginx' | 'apache';

export interface VmState {
  os: OsInfo;
  status: SoftwareStatus;
  /** Modul PHP yang termuat per versi terpasang (huruf kecil), dari `php<versi> -m`. */
  phpModules: Record<string, string[]>;
  nodeVersion: string | null;
  pythonVersion: string | null;
  /** Port TCP yang sedang didengarkan di VM (untuk memilih port akses). */
  listening?: number[];
}

export interface Choices {
  /** Domain situs (wajib untuk PHP/statis; opsional untuk aplikasi Node/Python). */
  domain: string | null;
  phpVersion?: string;
  webServer?: WebServer;
  migrate?: boolean;
  optimize?: boolean;
  createDb?: boolean;
  buildFrontend?: boolean;
  /** Isi data awal (`db:seed`) setelah migrasi pada deploy pertama. */
  seed?: boolean;
  /** Aplikasi Node/Python juga dibuka lewat port akses (butuh Nginx). */
  exposePort?: boolean;
}

export type DepState = 'ok' | 'install' | 'warn' | 'blocked';
export interface Dep {
  id: string;
  label: string;
  state: DepState;
  detail: string;
}

export interface DeployPlan {
  deps: Dep[];
  /** Urutan pemasangan (item katalog). Ekstensi PHP tambahan ada di `phpExtras`. */
  installs: InstallRequest[];
  phpExtras: string[];
  /** Paket apt tetap (bukan item katalog), mis. build-essential. */
  aptExtras: string[];
  blockers: string[];
  warnings: string[];
  chosen: {
    phpVersion: string | null;
    webServer: WebServer | null;
    migrate: boolean;
    optimize: boolean;
    createDb: boolean;
    buildFrontend: boolean;
    seed: boolean;
  };
  /** Pilihan "isi data awal": hanya ditawarkan bila source punya seeder dan migrasi dijalankan. */
  seed: { offered: boolean; note: string | null };
  /** Versi PHP yang boleh dipilih pengguna. */
  phpChoices: { version: string; installed: boolean }[];
  /** Perlu memilih web server (Nginx dan Apache sama-sama terpasang). */
  needWebServerChoice: boolean;
  domain: 'required' | 'optional' | 'none';
  /** Urutan langkah dalam bahasa manusia untuk ditampilkan sebelum menjalankan. */
  steps: string[];
}

const run = (ssh: SshClient, argv: string[], opts: Pick<ExecOptions, 'sudo'>) =>
  execRemote(ssh, argv, { ...opts, timeoutMs: 30_000 }).catch(() => ({
    code: -1,
    stdout: '',
    stderr: '',
    truncated: false,
  }));

export async function collectVmState(
  ssh: SshClient,
  opts: Pick<ExecOptions, 'sudo'>,
): Promise<VmState> {
  const status = await collectStatus(ssh, opts);
  const phpModules: Record<string, string[]> = {};
  for (const v of status.php.versions.filter((x) => x.installed)) {
    if (!PHP_VERSION.test(v.version)) continue;
    const r = await run(ssh, [`php${v.version}`, '-m'], opts);
    if (r.code === 0)
      phpModules[v.version] = r.stdout
        .split('\n')
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && !l.startsWith('['));
  }
  const [node, py, ss] = await Promise.all([
    run(ssh, ['node', '--version'], opts),
    run(ssh, ['python3', '--version'], opts),
    run(ssh, LISTENING_ARGV, opts),
  ]);
  return {
    os: status.os,
    status,
    phpModules,
    nodeVersion: node.code === 0 ? node.stdout.trim().replace(/^v/, '') || null : null,
    pythonVersion:
      py.code === 0 ? (/Python (\d+\.\d+(?:\.\d+)?)/.exec(py.stdout)?.[1] ?? null) : null,
    listening: ss.code === 0 ? parseListening(ss.stdout) : [],
  };
}

const item = (s: VmState, id: ItemId) => s.status.items.find((i) => i.id === id);
const installed = (s: VmState, id: ItemId): boolean => item(s, id)?.installed === true;

/** "2:18.19.0+dfsg-6~deb12u2" -> "18.19.0"; kosong -> null. */
const cleanVersion = (v: string | null | undefined): string | null => {
  const c = (v ?? '').replace(/^\d+:/, '').replace(/[-+~].*$/, '');
  return /^\d/.test(c) ? c : null;
};
/** Versi yang akan dipakai: yang terpasang, atau kandidat repositori OS bila belum terpasang. */
const nodeVersionOf = (s: VmState): string | null =>
  s.nodeVersion ?? cleanVersion(item(s, 'nodejs')?.candidate);
const pythonVersionOf = (s: VmState): string | null =>
  s.pythonVersion ?? cleanVersion(item(s, 'python')?.candidate);

const phpPackageNames = (v: string, exts: string[]) => exts.map((e) => `php${v}-${e}`);

export function planDeploy(a: Analysis, s: VmState, c: Choices): DeployPlan {
  const plan: DeployPlan = {
    deps: [],
    installs: [],
    phpExtras: [],
    aptExtras: [],
    blockers: [...a.problems],
    warnings: [...a.warnings],
    chosen: {
      phpVersion: null,
      webServer: null,
      migrate: false,
      optimize: false,
      createDb: false,
      buildFrontend: false,
      seed: false,
    },
    seed: { offered: false, note: null },
    phpChoices: [],
    needWebServerChoice: false,
    domain: 'none',
    steps: [],
  };
  const dep = (id: string, label: string, state: DepState, detail: string) =>
    plan.deps.push({ id, label, state, detail });
  const want = (r: InstallRequest) => {
    if (!plan.installs.some((i) => i.item === r.item && i.version === r.version))
      plan.installs.push(r);
  };
  const osOk = s.os.supported;
  if (!osOk && a.problems.length === 0)
    plan.blockers.push(
      `OS VM ini (${s.os.pretty || 'tidak dikenal'}) belum didukung installer panel (Debian dan Ubuntu). Pasang kebutuhan secara manual, lalu pakai tab Proyek.`,
    );
  if (a.problems.length > 0) {
    plan.domain = 'none';
    return plan; // tidak ada gunanya menyusun rencana bila source sendiri bermasalah
  }

  const needInstall = (
    id: ItemId,
    label: string,
    detailOk: string,
    detailInstall: string,
  ): boolean => {
    const it = item(s, id);
    if (it?.installed) {
      dep(id, label, 'ok', detailOk);
      return false;
    }
    if (it && !it.available) {
      dep(id, label, 'blocked', `${label} tidak tersedia di repositori VM ini.`);
      plan.blockers.push(
        `${label} tidak tersedia di repositori OS VM ini, jadi tidak bisa dipasang otomatis. Pasang manual lewat terminal, lalu ulangi.`,
      );
      return false;
    }
    dep(id, label, 'install', detailInstall);
    return true;
  };

  // --- Alat dasar (unzip/git/curl/rsync): dibutuhkan hampir semua jenis ---
  if (
    needInstall('base-tools', 'Alat dasar (git, unzip, curl)', 'Sudah terpasang.', 'Akan dipasang.')
  )
    want({ item: 'base-tools' });

  // --- Web server ---
  const hasNginx = installed(s, 'nginx');
  const hasApache = installed(s, 'apache');
  const needsWeb = a.family !== 'unknown';
  const appServer = a.family === 'node-server' || a.family === 'python';
  const webChoice = (): WebServer | null => {
    if (hasNginx && hasApache) {
      plan.needWebServerChoice = !appServer;
      return appServer ? 'nginx' : (c.webServer ?? null);
    }
    if (hasNginx) return 'nginx';
    if (hasApache) return 'apache';
    return null;
  };
  if (needsWeb) {
    let ws = webChoice();
    if (ws === null && !hasNginx && !hasApache) {
      const pick: WebServer = c.webServer === 'apache' && !appServer ? 'apache' : 'nginx';
      const id: ItemId = pick === 'apache' ? 'apache' : 'nginx';
      const it = item(s, id);
      if (it && !it.available) {
        dep(
          id,
          pick === 'nginx' ? 'Nginx' : 'Apache',
          'blocked',
          'Tidak tersedia di repositori VM ini.',
        );
        plan.blockers.push(
          `${pick === 'nginx' ? 'Nginx' : 'Apache'} tidak tersedia di repositori OS VM ini.`,
        );
      } else {
        dep(
          id,
          pick === 'nginx' ? 'Nginx' : 'Apache',
          'install',
          'Web server belum ada; akan dipasang.',
        );
        want({ item: id });
        ws = pick;
      }
    } else if (ws === null) {
      dep(
        'webserver',
        'Web server',
        'warn',
        'Nginx dan Apache sama-sama terpasang; pilih salah satu.',
      );
    } else {
      dep(ws, ws === 'nginx' ? 'Nginx' : 'Apache', 'ok', 'Sudah terpasang.');
    }
    if (appServer && c.domain && hasApache && !hasNginx) {
      dep(
        'nginx',
        'Nginx (reverse proxy)',
        'blocked',
        'Aplikasi Node/Python dengan domain butuh Nginx, tetapi hanya Apache yang terpasang.',
      );
      plan.blockers.push(
        'Domain untuk aplikasi Node.js/Python disalurkan lewat Nginx, tetapi VM ini memakai Apache. Kosongkan domain (aplikasi hanya di 127.0.0.1) atau pakai VM dengan Nginx.',
      );
    }
    // Aplikasi butuh Nginx bila punya domain atau port akses. VM yang hanya ber-Apache tidak dipasangi Nginx demi port.
    const needProxy = appServer && (!!c.domain || (!!c.exposePort && !(hasApache && !hasNginx)));
    plan.chosen.webServer = appServer ? (needProxy ? 'nginx' : null) : ws;
    if (appServer && !needProxy) {
      // tanpa domain dan port akses: tidak perlu web server; batalkan pemasangan Nginx yang tadi dijadwalkan
      const i = plan.installs.findIndex((x) => x.item === 'nginx');
      if (i >= 0) plan.installs.splice(i, 1);
      const d = plan.deps.findIndex((x) => x.id === 'nginx');
      if (d >= 0) plan.deps.splice(d, 1);
    }
  }
  plan.domain =
    a.family === 'php' || a.family === 'static' || a.family === 'node-static'
      ? 'required'
      : appServer
        ? 'optional'
        : 'none';

  // --- PHP ---
  if (a.family === 'php' && a.php) {
    const p = a.php;
    const versions = s.status.php.versions;
    const known = new Set(versions.map((v) => v.version));
    const instVersions = new Set(versions.filter((v) => v.installed).map((v) => v.version));
    const compat = p.compatible.filter((v) => PHP_VERSION.test(v));
    // Tanpa repositori tambahan, versi yang tidak ada di apt belum bisa dipasang; repositori bisa ditambahkan panel.
    const repoCanAdd = osOk && !s.status.php.repoInstalled;
    const installable = (v: string) => instVersions.has(v) || known.has(v) || repoCanAdd;
    plan.phpChoices = compat
      .filter(installable)
      .map((v) => ({ version: v, installed: instVersions.has(v) }));

    // Utamakan yang sudah terpasang, lalu yang ada di repositori OS, baru yang butuh repositori tambahan.
    const choices = plan.phpChoices.map((x) => x.version);
    const chosen: string | null =
      c.phpVersion && choices.includes(c.phpVersion)
        ? c.phpVersion
        : (pickVersion(
            choices.filter((v) => instVersions.has(v)),
            null,
            PHP_PREFERENCE,
          ) ??
          pickVersion(
            choices.filter((v) => known.has(v)),
            null,
            PHP_PREFERENCE,
          ) ??
          pickVersion(choices, null, PHP_PREFERENCE));
    if (!chosen) {
      dep(
        'php',
        'PHP',
        'blocked',
        `Tidak ada versi PHP yang memenuhi ${p.constraints.join(' dan ') || 'syarat aplikasi'} dan bisa dipasang.`,
      );
      plan.blockers.push(
        `PHP yang dibutuhkan aplikasi (${p.constraints.join(' dan ') || p.compatible.join(', ')}) tidak tersedia di repositori VM ini dan repositori tambahan tidak bisa dipakai.`,
      );
    } else {
      plan.chosen.phpVersion = chosen;
      const missingExt = [
        ...new Set([
          ...p.extensions.filter((e) => (INSTALLABLE_EXT as readonly string[]).includes(e)),
          ...(p.redis ? ['redis'] : []),
        ]),
      ];
      if (instVersions.has(chosen)) {
        const loaded = new Set(s.phpModules[chosen] ?? []);
        const lack = missingExt.filter((e) => !loaded.has(e));
        plan.phpExtras = lack;
        dep(
          'php',
          `PHP ${chosen}`,
          lack.length ? 'install' : 'ok',
          lack.length
            ? `Terpasang; ekstensi ${lack.join(', ')} akan ditambahkan.`
            : 'Terpasang dengan ekstensi yang dibutuhkan.',
        );
        if (lack.length) want({ item: 'php', version: chosen });
      } else {
        plan.phpExtras = missingExt;
        if (repoCanAdd && !known.has(chosen)) {
          dep(
            'php-repo',
            'Repositori PHP tambahan (Ondřej Surý)',
            'install',
            `PHP ${chosen} tidak ada di repositori OS; repositori tambahan akan ditambahkan.`,
          );
          want({ item: 'php-repo' });
        }
        dep(
          'php',
          `PHP ${chosen}`,
          'install',
          `Akan dipasang (FPM, CLI, dan ekstensi umum${missingExt.length ? `, plus ${missingExt.join(', ')}` : ''}).`,
        );
        want({ item: 'php', version: chosen });
      }
      if (p.composer) {
        if (
          needInstall(
            'composer',
            'Composer',
            'Sudah terpasang.',
            'Akan dipasang (installer resmi + verifikasi checksum).',
          )
        )
          want({ item: 'composer' });
      }
    }

    // Database
    if (p.db === 'mysql') {
      const has = installed(s, 'mariadb') || installed(s, 'mysql');
      if (has) dep('database', 'Server database (MySQL/MariaDB)', 'ok', 'Sudah terpasang.');
      else {
        const it = item(s, 'mariadb');
        if (it && !it.available) {
          dep(
            'database',
            'Server database (MariaDB)',
            'blocked',
            'Tidak tersedia di repositori VM ini.',
          );
          plan.blockers.push(
            'MariaDB tidak tersedia di repositori OS VM ini. Pasang database secara manual.',
          );
        } else {
          dep(
            'database',
            'Server database (MariaDB)',
            'install',
            'Aplikasi memakai MySQL/MariaDB; MariaDB akan dipasang.',
          );
          want({ item: 'mariadb' });
        }
      }
    } else if (p.db === 'sqlite') {
      dep(
        'database',
        'Database SQLite',
        'ok',
        'Berkas database dibuat otomatis; tidak butuh server database.',
      );
    } else if (p.db === 'pgsql') {
      dep(
        'database',
        'PostgreSQL',
        installed(s, 'postgresql') ? 'ok' : 'warn',
        installed(s, 'postgresql')
          ? 'Terpasang.'
          : 'Belum terpasang; pasang lewat menu Aplikasi lalu siapkan database. Migrasi dilewati.',
      );
    }
    if (p.redis) {
      if (
        needInstall(
          'redis',
          'Redis',
          'Sudah terpasang.',
          'Contoh .env memakai Redis; akan dipasang.',
        )
      )
        want({ item: 'redis' });
    }

    // Build frontend (Laravel + Vite/Mix)
    const nodeV = nodeVersionOf(s);
    if (p.frontendBuild) {
      // Versi tidak terbaca = anggap cukup; yang terbaca harus 18 ke atas (syarat Vite).
      if (nodeV === null || satisfies(nodeV, '>=18')) {
        plan.chosen.buildFrontend = c.buildFrontend ?? true;
      } else {
        plan.chosen.buildFrontend = false;
        plan.warnings.push(
          `Aset frontend (Vite/Mix) belum dibuild, tetapi Node.js di VM ini berversi ${nodeV}, terlalu lama untuk Vite (butuh 18+). Build dilewati: bangun aset di komputer Anda (npm run build) lalu sertakan folder public/build dalam arsip.`,
        );
      }
      if (plan.chosen.buildFrontend) {
        if (
          needInstall(
            'nodejs',
            'Node.js + npm',
            `Terpasang (${s.nodeVersion ?? 'versi OS'}).`,
            `Untuk build aset frontend; akan dipasang (${nodeV ?? 'versi repositori OS'}).`,
          )
        )
          want({ item: 'nodejs' });
      }
    }

    const laravel = p.siteKind === 'laravel';
    plan.chosen.createDb = laravel && p.db === 'mysql' ? (c.createDb ?? true) : false;
    plan.chosen.migrate =
      laravel && (p.db === 'sqlite' || (p.db === 'mysql' && plan.chosen.createDb))
        ? (c.migrate ?? true)
        : false;
    plan.chosen.optimize = laravel ? (c.optimize ?? true) : false;
    if (plan.chosen.migrate && p.seeder !== 'none') {
      // Bawaan menyala, kecuali berisiko: akun uji berpassword umum, atau data SQLite yang bisa dobel.
      const note =
        p.seeder === 'default'
          ? 'Seeder ini membuat akun uji test@example.com dengan password "password". Centang hanya bila memang mau, lalu segera ganti atau hapus akun itu.'
          : p.db === 'sqlite' && p.sqliteShipped
            ? 'Source sudah membawa berkas database SQLite. Centang hanya bila isinya masih kosong, supaya data tidak dobel.'
            : null;
      plan.seed = { offered: true, note };
      plan.chosen.seed = c.seed ?? note === null;
    }
    if (laravel && p.db === 'mysql' && !plan.chosen.createDb)
      plan.warnings.push(
        'Database tidak dibuat otomatis, jadi migrasi dilewati. Siapkan database lewat tombol "Siapkan database" lalu jalankan migrasi.',
      );
  }

  // --- Node.js ---
  if ((a.family === 'node-server' || a.family === 'node-static') && a.node) {
    const n = a.node;
    if (
      needInstall(
        'nodejs',
        'Node.js + npm',
        `Terpasang (${s.nodeVersion ?? 'versi OS'}).`,
        `Akan dipasang (${nodeVersionOf(s) ?? 'versi repositori OS'}).`,
      )
    )
      want({ item: 'nodejs' });
    const have = nodeVersionOf(s);
    if (n.constraint && have && !satisfies(have, n.constraint)) {
      const d = plan.deps.find((x) => x.id === 'nodejs');
      if (d) d.state = d.state === 'install' ? 'install' : 'warn';
      plan.warnings.push(
        `Aplikasi meminta Node.js ${n.constraint}, tetapi versi di VM ini ${have}${installed(s, 'nodejs') ? '' : ' (versi repositori OS)'}. Build atau menjalankan aplikasi bisa gagal. Pasang Node.js versi lebih baru lewat terminal (mis. NodeSource) lalu ulangi.`,
      );
    }
    if (n.native.length) {
      plan.aptExtras.push('build-essential', 'python3');
      dep(
        'build-tools',
        'Alat kompilasi (build-essential)',
        'install',
        `Untuk dependensi native: ${n.native.join(', ')}.`,
      );
    }
  }

  // --- Python ---
  if (a.family === 'python' && a.python) {
    const py = a.python;
    if (
      needInstall(
        'python',
        'Python 3 (venv + pip)',
        `Terpasang (${s.pythonVersion ?? 'versi OS'}).`,
        `Akan dipasang (${pythonVersionOf(s) ?? 'versi repositori OS'}).`,
      )
    )
      want({ item: 'python' });
    const have = pythonVersionOf(s);
    if (py.constraint && have && !satisfies(have, py.constraint))
      plan.warnings.push(
        `Aplikasi meminta Python ${py.constraint}, tetapi versi di VM ini ${have}. Instalasi dependensi bisa gagal.`,
      );
    if (py.systemPackages.length) {
      plan.aptExtras.push(...py.systemPackages);
      dep(
        'build-libs',
        'Pustaka sistem untuk dependensi Python',
        'install',
        `Akan dipasang: ${py.systemPackages.join(', ')}.`,
      );
    }
  }

  plan.aptExtras = [...new Set(plan.aptExtras)];
  plan.steps = describeSteps(a, plan, c);
  return plan;
}

const appReachStep = (plan: DeployPlan, c: Choices): string => {
  if (c.domain) return `Membuat reverse proxy Nginx untuk ${c.domain}.`;
  return plan.chosen.webServer
    ? 'Aplikasi berjalan di 127.0.0.1; Nginx meneruskannya lewat port akses.'
    : 'Aplikasi hanya mendengarkan di 127.0.0.1 (tanpa domain).';
};

function describeSteps(a: Analysis, plan: DeployPlan, c: Choices): string[] {
  const out: string[] = [];
  const todo = plan.deps.filter((d) => d.state === 'install');
  if (todo.length) out.push(`Memasang: ${todo.map((d) => d.label).join(', ')}.`);
  if (a.family === 'php') {
    out.push('Menyiapkan situs dan konfigurasi web server.');
    out.push('Menyalin source code ke folder situs.');
    if (a.php?.composer) out.push('Menjalankan composer install (tanpa paket dev).');
    if (plan.chosen.buildFrontend) out.push('Membuild aset frontend (npm ci, npm run build).');
    if (a.php?.siteKind === 'laravel') {
      out.push(
        'Menyiapkan .env (APP_ENV=production, APP_DEBUG=false), APP_KEY, dan symlink storage.',
      );
      if (plan.chosen.createDb)
        out.push('Membuat database dan user khusus, lalu mengisi DB_* di .env.');
      if (plan.chosen.migrate) out.push('Menjalankan migrasi database.');
      if (plan.chosen.seed) out.push('Mengisi data awal (db:seed).');
      if (plan.chosen.optimize) out.push('Cache konfigurasi, route, dan view.');
    }
  } else if (a.family === 'node-server' && a.node) {
    out.push('Menyalin source code ke /var/www dan memasang dependensi (npm).');
    if (a.node.hasBuild) out.push('Menjalankan npm run build.');
    out.push(`Membuat service systemd yang menjalankan: ${a.node.start}.`);
    out.push(appReachStep(plan, c));
  } else if (a.family === 'node-static' && a.node) {
    out.push('Menyalin source code, memasang dependensi (npm), lalu npm run build.');
    out.push(`Melayani folder hasil build "${a.node.outDir}" sebagai situs statis.`);
  } else if (a.family === 'python' && a.python) {
    out.push('Menyalin source code, membuat virtualenv, dan memasang dependensi (pip).');
    out.push(`Membuat service systemd yang menjalankan: ${a.python.start}.`);
    out.push(appReachStep(plan, c));
  } else if (a.family === 'static') {
    out.push('Menyalin file ke folder situs statis.');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Langkah pemasangan (apt) dari rencana
// ---------------------------------------------------------------------------------------------

/**
 * Ubah daftar pemasangan menjadi langkah apt. `apt-get update` hanya dijalankan sekali di awal (dan oleh
 * pemasangan repositori PHP itu sendiri), bukan sebelum setiap item.
 */
export function installSteps(plan: DeployPlan, s: VmState): Step[] {
  const steps: Step[] = [];
  let updated = false;
  const push = (list: Step[]) => {
    for (const st of list) {
      if (st.title === aptUpdate().title) {
        if (updated) continue;
        updated = true;
      }
      steps.push(st);
    }
  };
  const phpVersions = [
    ...new Set([
      ...s.status.php.versions.map((v) => v.version),
      ...(s.status.php.repoInstalled ? [] : KNOWN_PHP_VERSIONS),
      ...(plan.installs.some((i) => i.item === 'php-repo') ? KNOWN_PHP_VERSIONS : []),
    ]),
  ];
  for (const req of plan.installs) {
    if (req.item === 'php' && req.version) {
      // Ekstensi tambahan dipasang satu per satu dan boleh gagal (paketnya tidak ada di semua repositori).
      const already =
        s.status.php.versions.find((v) => v.version === req.version)?.installed === true;
      if (already) push([aptUpdate()]);
      else
        push(
          buildPlan({ item: 'php', version: req.version }, s.os, { phpVersions, pgVersions: [] })
            .steps,
        );
      for (const e of plan.phpExtras)
        steps.push({
          ...aptInstall(`Pasang ekstensi PHP ${e}`, phpPackageNames(req.version, [e])),
          tolerateFail: true,
        });
      continue;
    }
    const built = buildPlan(req, s.os, { phpVersions, pgVersions: [] });
    if (req.item === 'php-repo') {
      steps.push(...built.steps);
      updated = true; // pemasangan repositori sudah menutup dengan apt-get update
      continue;
    }
    push(built.steps);
  }
  if (plan.aptExtras.length) {
    push([aptUpdate()]);
    steps.push(aptInstall(`Pasang paket pendukung (${plan.aptExtras.join(', ')})`, plan.aptExtras));
  }
  return steps;
}
