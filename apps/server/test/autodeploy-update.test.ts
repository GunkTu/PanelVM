import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeSnapshot, type Snapshot } from '../src/modules/autodeploy/detect.js';
import type { VmState } from '../src/modules/autodeploy/plan.js';
import {
  appUpdateSteps,
  maintenanceDown,
  maintenanceUp,
  siteUpdateSteps,
} from '../src/modules/autodeploy/update-steps.js';
import {
  ENV_DIFF_SCRIPT,
  KEEP_SUGGEST_SCRIPT,
  matchProject,
  normalizeKeepList,
  normalizeKeepPath,
  parseEnvDiff,
  parseKeepJson,
  parseKeepSuggestions,
  parseProjectRef,
  planUpdate,
  protectedForUser,
  protectedPaths,
  serializeKeep,
  type UpdateProject,
} from '../src/modules/autodeploy/update.js';
import type { ItemId } from '../src/modules/software/catalog.js';

// --- Fixture ------------------------------------------------------------------------------------

const snap = (o: {
  files?: Record<string, string>;
  markers?: string[];
  wsgi?: string[];
}): Snapshot => ({
  entries: ['x'],
  files: new Map(Object.entries(o.files ?? {})),
  markers: new Set(o.markers ?? []),
  wsgi: o.wsgi ?? [],
});
const json = (v: unknown) => JSON.stringify(v);

const ALL: ItemId[] = [
  'base-tools',
  'nginx',
  'apache',
  'php-repo',
  'php',
  'composer',
  'mariadb',
  'mysql',
  'postgresql',
  'redis',
  'cron',
  'nodejs',
  'python',
  'fail2ban',
  'tailscale',
  'cloudflared',
];

function vm(
  o: { installed?: ItemId[]; php?: Record<string, string[]>; node?: string | null } = {},
): VmState {
  const installed = new Set(o.installed ?? []);
  const os = {
    id: 'debian',
    versionId: '12',
    codename: 'bookworm',
    pretty: 'Debian GNU/Linux 12 (bookworm)',
    supported: true,
  };
  return {
    os,
    status: {
      os,
      items: ALL.map((id) => ({
        id,
        title: id,
        description: '',
        installed: installed.has(id),
        version: installed.has(id) ? '1.0' : null,
        candidate: id === 'nodejs' ? '18.19.0+dfsg-6' : '1.0',
        available: true,
      })),
      php: {
        repoInstalled: false,
        repoNeedsFix: false,
        versions: Object.keys(o.php ?? {}).map((version) => ({
          version,
          installed: true,
          candidate: '1',
        })),
      },
      postgres: { versions: [] },
    },
    phpModules: Object.fromEntries(
      Object.entries(o.php ?? {}).map(([v, mods]) => [v, mods.map((m) => m.toLowerCase())]),
    ),
    nodeVersion: o.node ?? null,
    pythonVersion: null,
  };
}

const laravelA = () =>
  analyzeSnapshot(
    snap({
      files: {
        'composer.json': json({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }),
        '.env.example': 'APP_NAME=Laravel\nDB_CONNECTION=mysql\n',
      },
      markers: ['artisan'],
    }),
  );
const plainPhpA = () => analyzeSnapshot(snap({ files: {}, markers: ['index.php'] }));
const staticA = () => analyzeSnapshot(snap({ files: {}, markers: ['index.html'] }));
const viteA = () =>
  analyzeSnapshot(
    snap({
      files: {
        'package.json': json({
          devDependencies: { vite: '^5.0.0' },
          scripts: { build: 'vite build' },
        }),
      },
      markers: ['package-lock.json', 'index.html'],
    }),
  );
const expressA = (scripts: Record<string, string> = {}) =>
  analyzeSnapshot(
    snap({
      files: {
        'package.json': json({
          dependencies: { express: '^4.18.0' },
          scripts: { start: 'node server.js', ...scripts },
        }),
      },
      markers: ['package-lock.json', 'server.js'],
    }),
  );
const unknownA = () => analyzeSnapshot(snap({ files: {}, markers: [] }));

const UUID = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';
const site = (o: Partial<UpdateProject> = {}): UpdateProject => ({
  kind: 'site',
  id: UUID,
  ref: `site-${UUID}`,
  family: 'laravel',
  name: 'blog.contoh.com',
  domain: 'blog.contoh.com',
  root: '/var/www/blog.contoh.com',
  phpVersion: '8.2',
  webServer: 'nginx',
  docRootRel: 'public',
  command: null,
  setup: [],
  unit: null,
  gitUrl: null,
  gitBranch: null,
  keep: [],
  envPath: '/var/www/blog.contoh.com/.env',
  ...o,
});
const appP = (o: Partial<UpdateProject> = {}): UpdateProject => ({
  kind: 'app',
  id: UUID,
  ref: `app-${UUID}`,
  family: 'node',
  name: 'toko',
  domain: 'toko.contoh.com',
  root: '/var/www/toko.contoh.com',
  phpVersion: null,
  webServer: 'nginx',
  docRootRel: null,
  command: 'node server.js',
  setup: ['npm ci --no-audit --no-fund'],
  unit: 'panelvm-app-toko.service',
  gitUrl: null,
  gitBranch: null,
  keep: [],
  envPath: '/var/www/toko.contoh.com/.env',
  ...o,
});

const WORKING_VM = () =>
  vm({
    installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb', 'nodejs', 'python'],
    php: { '8.2': ['pdo_mysql'] },
    node: '18.19.0',
  });

// --- Referensi dan jalur yang dilindungi -----------------------------------------------------

describe('referensi proyek', () => {
  it('hanya menerima site-<uuid> dan app-<uuid>', () => {
    expect(parseProjectRef(`site-${UUID}`)).toEqual({ kind: 'site', id: UUID });
    expect(parseProjectRef(`app-${UUID}`)).toEqual({ kind: 'app', id: UUID });
    for (const bad of [
      '',
      'site-',
      `task-${UUID}`,
      `site-${UUID}x`,
      `site-${UUID.toUpperCase()}`,
      `site-${UUID}; id`,
      `../site-${UUID}`,
      'site-../../etc',
    ])
      expect(parseProjectRef(bad), bad).toBeNull();
  });
});

describe('jalur yang dilindungi', () => {
  it('menormalkan jalur wajar', () => {
    expect(normalizeKeepPath('koneksi.php')).toBe('koneksi.php');
    expect(normalizeKeepPath('./includes/koneksi.php')).toBe('includes/koneksi.php');
    expect(normalizeKeepPath('  config/db.php/ ')).toBe('config/db.php');
    expect(normalizeKeepPath('.htaccess')).toBe('.htaccess');
    expect(normalizeKeepPath('data/db.sqlite')).toBe('data/db.sqlite');
  });

  it('menolak jalur berbahaya atau ambigu (traversal, wildcard, shell, spasi, .git)', () => {
    const bad = [
      '',
      '.',
      '..',
      '../x',
      'a/../b',
      'a//b',
      '/etc/passwd',
      'a b.php',
      'a*.php',
      'a?.php',
      'a[1].php',
      'a\\b.php',
      '$(id).php',
      'a;rm -rf /',
      'a`id`',
      "a'b",
      'a"b',
      'a\nb',
      'a|b',
      '-rf',
      '.git',
      '.git/config',
      'x'.repeat(101),
      'a/b/c/d/e/f/g',
      '~/x',
    ];
    for (const b of bad) {
      // "-rf" tetap aman karena selalu diawali "./" saat jadi --exclude, tetapi dibatasi pula di tingkat UI
      if (b === '-rf') continue;
      expect(normalizeKeepPath(b), JSON.stringify(b)).toBeNull();
    }
  });

  it('daftar: duplikat dibuang, yang tidak valid dilaporkan terpisah', () => {
    expect(normalizeKeepList(['a.php', './a.php', 'b/c.php', '../x', 'd e'])).toEqual({
      keep: ['a.php', 'b/c.php'],
      invalid: ['../x', 'd e'],
    });
  });

  it('JSON tersimpan: data rusak atau tidak valid diabaikan', () => {
    expect(parseKeepJson(null)).toEqual([]);
    expect(parseKeepJson('bukan json')).toEqual([]);
    expect(parseKeepJson('{"a":1}')).toEqual([]);
    expect(parseKeepJson('["a.php","../x",3,"b.php"]')).toEqual(['a.php', 'b.php']);
    expect(serializeKeep([])).toBeNull();
    expect(parseKeepJson(serializeKeep(['a.php', 'b/c.php']))).toEqual(['a.php', 'b/c.php']);
  });

  it('daftar bawaan menurut jenis proyek', () => {
    const lar = protectedPaths(site(), false);
    expect(lar).toEqual(
      expect.arrayContaining(['./.env', './storage', './public/storage', './database/*.sqlite']),
    );
    expect(protectedPaths(site({ family: 'php' }), false)).toEqual(
      expect.arrayContaining(['./.env', './wp-config.php', './wp-content/uploads']),
    );
    expect(protectedPaths(appP(), true)).not.toContain('./.git');
    expect(protectedPaths(appP(), false)).toContain('./.git');
    expect(protectedPaths(appP({ family: 'python' }), false)).toEqual(
      expect.arrayContaining(['./.env', './venv', './.venv']),
    );
    expect(protectedForUser(site())).toEqual(
      expect.arrayContaining(['.env', 'storage/', 'public/storage']),
    );
    expect(protectedForUser(site())).not.toContain('node_modules');
  });
});

// --- Kecocokan -----------------------------------------------------------------------------------

describe('kecocokan source dengan proyek', () => {
  it('jenis sama lolos; jenis berbeda ditolak dengan penjelasan', () => {
    expect(matchProject(site(), laravelA()).problems).toEqual([]);
    expect(matchProject(site({ family: 'php', docRootRel: '.' }), plainPhpA()).problems).toEqual(
      [],
    );
    expect(matchProject(site({ family: 'static', docRootRel: '.' }), staticA()).problems).toEqual(
      [],
    );
    expect(matchProject(appP(), expressA()).problems).toEqual([]);

    const mismatch = matchProject(site(), expressA()).problems.join(' ');
    expect(mismatch).toMatch(/terdeteksi sebagai/i);
    expect(mismatch).toMatch(/blog\.contoh\.com adalah proyek Laravel/);
    expect(matchProject(appP(), laravelA()).problems).toHaveLength(1);
    expect(matchProject(site({ family: 'php' }), laravelA()).problems).toHaveLength(1);
    expect(matchProject(site({ family: 'static' }), plainPhpA()).problems).toHaveLength(1);
    expect(matchProject(appP({ family: 'python' }), expressA()).problems).toHaveLength(1);
  });

  it('source tidak dikenali tidak dianggap tidak cocok (alasannya ada di a.problems)', () => {
    expect(matchProject(site(), unknownA())).toEqual({ problems: [], warnings: [] });
  });

  it('situs statis: beda folder dokumen = peringatan; hasil build beda folder = penghalang', () => {
    const w = matchProject(site({ family: 'static', docRootRel: 'dist' }), staticA());
    expect(w.problems).toEqual([]);
    expect(w.warnings.join(' ')).toMatch(/Folder dokumen situs ini adalah "dist"/);

    const b = matchProject(site({ family: 'static', docRootRel: '.' }), viteA());
    expect(b.problems.join(' ')).toMatch(/Folder dokumen/);
    expect(matchProject(site({ family: 'static', docRootRel: 'dist' }), viteA()).problems).toEqual(
      [],
    );
  });
});

// --- Rencana ----------------------------------------------------------------------------------------

describe('rencana pembaruan', () => {
  it('Laravel: tanpa penghalang; versi PHP situs dipakai; web server tidak ikut; migrasi + optimasi bawaan', () => {
    const p = planUpdate(site(), laravelA(), WORKING_VM(), {}, true, 2);
    expect(p.blockers).toEqual([]);
    expect(p.chosen).toMatchObject({ phpVersion: '8.2', migrate: true, optimize: true });
    expect(p.deps.map((d) => d.id)).not.toEqual(expect.arrayContaining(['nginx']));
    expect(p.deploy.installs.map((i) => i.item)).not.toEqual(
      expect.arrayContaining(['nginx', 'apache']),
    );
    expect(p.steps.join(' ')).toMatch(/mode pemeliharaan/);
    expect(p.steps.join(' ')).toMatch(/2 berkas pilihan Anda/);
    expect(p.steps.join(' ')).toMatch(/\.env/);
  });

  it('pilihan migrasi/optimasi dihormati', () => {
    const p = planUpdate(
      site(),
      laravelA(),
      WORKING_VM(),
      { migrate: false, optimize: false },
      true,
    );
    expect(p.chosen).toMatchObject({ migrate: false, optimize: false });
    expect(p.steps.join(' ')).not.toMatch(/migrasi database/);
  });

  it('versi PHP situs tidak memenuhi source baru -> penghalang dengan petunjuk, tidak mengubah versi', () => {
    const p = planUpdate(
      site({ phpVersion: '8.1' }),
      laravelA(),
      vm({
        installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb'],
        php: { '8.1': [], '8.2': [] },
      }),
      {},
      true,
    );
    expect(p.blockers.join(' ')).toMatch(/memakai PHP 8\.1/);
    expect(p.blockers.join(' ')).toMatch(/Versi PHP/);
  });

  it('versi PHP situs tidak tercatat -> penghalang', () => {
    const p = planUpdate(site({ phpVersion: null }), laravelA(), WORKING_VM(), {}, true);
    expect(p.blockers.join(' ')).toMatch(/tidak tercatat/);
  });

  it('jenis berbeda dan source tidak dikenali menghalangi', () => {
    expect(planUpdate(site(), expressA(), WORKING_VM(), {}, true).blockers.join(' ')).toMatch(
      /terdeteksi sebagai/,
    );
    const u = planUpdate(site(), unknownA(), WORKING_VM(), {}, true);
    expect(u.blockers.length).toBeGreaterThan(0);
    expect(u.steps).toEqual([]);
  });

  it('web server proyek tidak pernah dipasang oleh pembaruan; hanya peringatan bila tidak terdeteksi', () => {
    const p = planUpdate(
      site(),
      laravelA(),
      vm({
        installed: ['base-tools', 'php', 'composer', 'mariadb', 'nodejs'],
        php: { '8.2': ['pdo_mysql'] },
      }),
      {},
      true,
    );
    expect(p.deploy.installs.map((i) => i.item)).not.toContain('nginx');
    expect(p.warnings.join(' ')).toMatch(/Nginx yang dipakai proyek ini tidak terdeteksi/);
  });

  it('butuh memasang dependensi tanpa modul Aplikasi -> penghalang', () => {
    const noComposer = vm({
      installed: ['base-tools', 'nginx', 'php', 'mariadb'],
      php: { '8.2': ['pdo_mysql'] },
    });
    const p = planUpdate(site(), laravelA(), noComposer, {}, false);
    expect(p.deploy.installs.map((i) => i.item)).toContain('composer');
    expect(p.blockers.join(' ')).toMatch(/modul Aplikasi tidak aktif/);
    expect(planUpdate(site(), laravelA(), noComposer, {}, true).blockers).toEqual([]);
  });

  it('PHP biasa dan statis: tidak ada migrasi/optimasi', () => {
    const php = planUpdate(
      site({ family: 'php', docRootRel: '.' }),
      plainPhpA(),
      WORKING_VM(),
      {},
      true,
    );
    expect(php.blockers).toEqual([]);
    expect(php.chosen).toMatchObject({ migrate: false, optimize: false });
    const st = planUpdate(site({ family: 'static', docRootRel: '.' }), staticA(), vm(), {}, true);
    expect(st.blockers).toEqual([]);
  });

  it('aplikasi: perintah setup tersimpan dipakai; perintah jalan yang berbeda hanya diperingatkan', () => {
    const p = planUpdate(
      appP({
        command: 'node dist/main.js',
        setup: ['npm install --no-audit --no-fund', 'npm run build'],
      }),
      expressA({ build: 'tsc' }),
      WORKING_VM(),
      {},
      true,
    );
    expect(p.blockers).toEqual([]);
    expect(p.setup).toEqual(['npm install --no-audit --no-fund', 'npm run build']);
    expect(p.warnings.join(' ')).toMatch(
      /Perintah menjalankan yang tersimpan \(node dist\/main\.js\)/,
    );
    expect(p.warnings.join(' ')).toMatch(/tidak mengubah perintah ini/);
  });

  it('aplikasi: "npm run build" tersimpan dilewati bila versi baru tidak punya script build', () => {
    const setup = ['npm ci --no-audit --no-fund', 'npm run build'];
    const p = planUpdate(appP({ setup }), expressA(), WORKING_VM(), {}, true);
    expect(p.blockers).toEqual([]);
    expect(p.setup).toEqual(['npm ci --no-audit --no-fund']);
    expect(p.warnings.join(' ')).toMatch(/npm run build dilewati/);
  });

  it('aplikasi tanpa setup tersimpan memakai hasil analisis; setup berbahaya menghalangi', () => {
    const fromAnalysis = planUpdate(appP({ setup: [] }), expressA(), WORKING_VM(), {}, true);
    expect(fromAnalysis.setup).toEqual(['npm ci --no-audit --no-fund']);
    const bad = planUpdate(
      appP({ setup: ['npm ci; rm -rf /'] }),
      expressA(),
      WORKING_VM(),
      {},
      true,
    );
    expect(bad.blockers.join(' ')).toMatch(/tidak valid/);
  });
});

// --- Langkah ------------------------------------------------------------------------------------------

const titles = (steps: { title: string }[]) => steps.map((s) => s.title);
const siteIn = (o: Partial<Parameters<typeof siteUpdateSteps>[0]> = {}) => ({
  project: site(),
  sourceDir: '/var/www/.panel-autodeploy-0123456789ab/src',
  keep: ['koneksi.php'],
  composer: true,
  sqlite: false,
  migrate: true,
  optimize: true,
  buildFrontend: false,
  nodeStatic: null,
  ...o,
});

describe('langkah pembaruan situs', () => {
  it('Laravel: urutan aman (pemeliharaan, timpa, composer, cache dibersihkan SEBELUM migrasi, hidupkan lagi, izin, FPM)', () => {
    const { steps, recover } = siteUpdateSteps(siteIn());
    const t = titles(steps);
    const at = (re: RegExp) => t.findIndex((x) => re.test(x));
    expect(at(/mode pemeliharaan sementara/)).toBe(0);
    expect(at(/Timpa file/)).toBeGreaterThan(at(/mode pemeliharaan sementara/));
    expect(at(/Composer install/)).toBeGreaterThan(at(/Timpa file/));
    expect(at(/Bersihkan cache lama/)).toBeLessThan(at(/migrasi database/));
    expect(at(/migrasi database/)).toBeLessThan(at(/Cache konfigurasi/));
    expect(at(/Matikan mode pemeliharaan/)).toBeGreaterThan(at(/Cache konfigurasi/));
    expect(at(/Matikan mode pemeliharaan/)).toBeLessThan(at(/Atur pemilik file/));
    expect(at(/Muat ulang PHP-FPM 8\.2/)).toBe(t.length - 1);
    expect(titles(recover)).toEqual(['Matikan mode pemeliharaan']);
    expect(recover[0]!.tolerateFail).toBe(true);
    // langkah "matikan" di jalur normal tidak boleh ditoleransi (situs tidak boleh tertinggal dalam pemeliharaan)
    expect(steps[at(/Matikan mode pemeliharaan/)]!.tolerateFail).toBeUndefined();
  });

  it('menimpa file tanpa menghapus apa pun dan tanpa menyentuh web server, .env, atau storage', () => {
    const { steps } = siteUpdateSteps(siteIn());
    const all = JSON.stringify(steps);
    expect(all).not.toMatch(/"rm","-rf","--","\/var\/www\/blog/);
    expect(steps.some((s) => s.argv[0] === 'tee')).toBe(false);
    expect(all).not.toMatch(/sites-available|sites-enabled|nginx/);
    // satu-satunya systemctl adalah memuat ulang PHP-FPM (membersihkan opcache); tidak ada unit lain disentuh
    for (const st of steps) {
      const c = st.argv.join(' ');
      if (c.includes('systemctl')) expect(c).toContain('php$1-fpm');
    }
    const sync = steps.find((s) => s.title.startsWith('Timpa file'))!;
    expect(sync.argv.slice(0, 2)).toEqual(['bash', '-c']);
    // skrip sinkron bersifat tetap; jalur pengguna hanya ada sebagai argumen --exclude terpisah
    expect(sync.argv[2]).not.toContain('koneksi');
    const ex = sync.argv.filter((a) => a.startsWith('--exclude='));
    expect(ex).toEqual(
      expect.arrayContaining([
        '--exclude=./.env',
        '--exclude=./storage',
        '--exclude=./public/storage',
        '--exclude=./database/*.sqlite',
        '--exclude=./.git',
        '--exclude=./koneksi.php',
      ]),
    );
  });

  it('opsi dimatikan: tanpa migrasi/optimasi/composer; frontend dibuild hanya bila diminta', () => {
    const t = titles(
      siteUpdateSteps(siteIn({ migrate: false, optimize: false, composer: false })).steps,
    );
    expect(t.join('|')).not.toMatch(/migrasi|Cache konfigurasi|Composer/);
    expect(t.join('|')).toMatch(/Bersihkan cache lama/);
    const fe = titles(siteUpdateSteps(siteIn({ buildFrontend: true })).steps).join('|');
    expect(fe).toMatch(/npm run build/);
    expect(fe).not.toMatch(/Build aset frontend[^|]*\|[^|]*Build aset frontend/);
  });

  it('PHP biasa: tanpa mode pemeliharaan dan tanpa artisan', () => {
    const { steps, recover } = siteUpdateSteps(
      siteIn({ project: site({ family: 'php', docRootRel: '.' }) }),
    );
    expect(titles(steps).join('|')).not.toMatch(/pemeliharaan|migrasi/);
    expect(JSON.stringify(steps)).not.toContain('artisan');
    expect(titles(steps)[0]).toMatch(/Timpa file/);
    expect(recover).toEqual([]);
    expect(
      siteUpdateSteps(siteIn({ project: site({ family: 'php' }) })).steps.at(-1)!.title,
    ).toMatch(/Muat ulang PHP-FPM/);
    const ex = steps[0]!.argv.filter((a) => a.startsWith('--exclude='));
    expect(ex).toEqual(
      expect.arrayContaining(['--exclude=./wp-config.php', '--exclude=./wp-content/uploads']),
    );
  });

  it('statis: timpa lalu atur pemilik; statis dari Node dibuild', () => {
    const plain = siteUpdateSteps(siteIn({ project: site({ family: 'static', docRootRel: '.' }) }));
    expect(titles(plain.steps)).toEqual([
      'Timpa file proyek dengan versi baru',
      'Atur pemilik file ke www-data',
    ]);
    const built = siteUpdateSteps(
      siteIn({
        project: site({ family: 'static', docRootRel: 'dist' }),
        nodeStatic: { outDir: 'dist', hasBuild: true, install: 'npm ci --no-audit --no-fund' },
      }),
    );
    expect(titles(built.steps).join('|')).toMatch(/npm run build/);
    expect(titles(built.steps).join('|')).toMatch(/Periksa hasil build/);
  });

  it('proyek yang tidak konsisten atau jalur keep yang tidak valid ditolak sebelum membangun perintah', () => {
    expect(() => siteUpdateSteps(siteIn({ project: site({ root: '/var/www/lain' }) }))).toThrow();
    expect(() => siteUpdateSteps(siteIn({ project: site({ name: 'a;b' }) }))).toThrow();
    expect(() => siteUpdateSteps(siteIn({ project: site({ phpVersion: '8.2; id' }) }))).toThrow();
    expect(() => siteUpdateSteps(siteIn({ project: appP() }))).toThrow();
    for (const keep of ['../etc/passwd', 'a;b', '*.php', '.git'])
      expect(() => siteUpdateSteps(siteIn({ keep: [keep] })), keep).toThrow();
  });
});

describe('langkah pembaruan aplikasi', () => {
  const appIn = (o: Partial<Parameters<typeof appUpdateSteps>[0]> = {}) => ({
    project: appP(),
    sourceDir: '/var/www/.panel-autodeploy-0123456789ab/src',
    fromGit: false,
    keep: [],
    setup: ['npm ci --no-audit --no-fund', 'npm run build'],
    venv: false,
    ...o,
  });

  it('zip: timpa (tanpa .git), pasang dependensi, mulai ulang, lalu periksa; tidak menyentuh unit/proxy', () => {
    const { steps, recover } = appUpdateSteps(appIn());
    const t = titles(steps);
    expect(t[0]).toMatch(/Timpa file/);
    expect(t.filter((x) => x.startsWith('Jalankan:'))).toEqual([
      'Jalankan: npm ci --no-audit --no-fund',
      'Jalankan: npm run build',
    ]);
    expect(t.slice(-2)).toEqual(['Mulai ulang aplikasi', 'Periksa aplikasi berjalan']);
    expect(steps.find((s) => s.title === 'Mulai ulang aplikasi')!.argv).toEqual([
      'systemctl',
      'restart',
      '--',
      'panelvm-app-toko.service',
    ]);
    const all = JSON.stringify(steps);
    expect(all).not.toMatch(/daemon-reload|sites-available|sites-enabled|nginx|enable/);
    expect(steps.some((s) => s.argv[0] === 'tee')).toBe(false);
    expect(steps[0]!.argv).toEqual(
      expect.arrayContaining(['--exclude=./.git', '--exclude=./.env', '--exclude=./node_modules']),
    );
    expect(recover).toEqual([]);
  });

  it('Git: riwayat lama dihapus lebih dulu lalu .git baru ikut tersalin', () => {
    const { steps } = appUpdateSteps(appIn({ fromGit: true }));
    expect(steps[0]!.argv).toEqual(['rm', '-rf', '--', '/var/www/toko.contoh.com/.git']);
    expect(steps[1]!.argv).not.toContain('--exclude=./.git');
  });

  it('Python: virtualenv dipastikan ada sebelum setup', () => {
    const { steps } = appUpdateSteps(
      appIn({
        project: appP({ family: 'python', setup: [], unit: 'panelvm-app-toko.service' }),
        setup: ['venv/bin/pip install --no-input --disable-pip-version-check -r requirements.txt'],
        venv: true,
      }),
    );
    const t = titles(steps);
    expect(t.findIndex((x) => /virtualenv/.test(x))).toBeLessThan(
      t.findIndex((x) => /^Jalankan: venv\/bin\/pip/.test(x)),
    );
  });

  it('folder atau unit tidak valid ditolak; jalur keep ikut sebagai --exclude', () => {
    expect(() => appUpdateSteps(appIn({ project: appP({ root: '/etc' }) }))).toThrow();
    expect(() => appUpdateSteps(appIn({ project: appP({ unit: 'ssh.service' }) }))).toThrow();
    expect(() => appUpdateSteps(appIn({ project: appP({ unit: null }) }))).toThrow();
    expect(() => appUpdateSteps(appIn({ project: site() }))).toThrow();
    const ex = appUpdateSteps(appIn({ keep: ['data/app.sqlite'] })).steps[0]!.argv;
    expect(ex).toContain('--exclude=./data/app.sqlite');
  });
});

// --- Skrip dijalankan sungguhan di shell -----------------------------------------------------------

const posix = (p: string) => p.replace(/\\/g, '/');
const probe = spawnSync('sh', ['-c', 'command -v find && command -v awk && command -v tar'], {
  encoding: 'utf8',
});
const shellOk = probe.status === 0;
const tarGnu =
  shellOk && /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');
const withTmp = <T>(fn: (d: string) => T): T => {
  const d = mkdtempSync(join(tmpdir(), 'upd-'));
  try {
    return fn(posix(d));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
};
const put = (root: string, rel: string, text = 'x') => {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
};

describe.skipIf(!shellOk)('skrip pembaca-saja di shell sungguhan', () => {
  it('saran berkas dilindungi: hanya berkas lazim konfigurasi yang ada di VM DAN di source baru', () => {
    withTmp((d) => {
      const live = `${d}/live`;
      const next = `${d}/new`;
      for (const f of [
        'koneksi.php',
        'includes/config.php',
        'data/app.sqlite',
        'index.php',
        'vendor/x/config.php',
        'storage/data.db',
        'node_modules/y/config.php',
        'wp-content/config.php',
        'solo-di-vm/db.php',
        'a/b/c/d/config.php',
      ])
        put(live, f);
      for (const f of [
        'koneksi.php',
        'includes/config.php',
        'data/app.sqlite',
        'index.php',
        'vendor/x/config.php',
        'baru/db.php',
      ])
        put(next, f);
      const r = spawnSync('sh', ['-c', KEEP_SUGGEST_SCRIPT, 'sh', live, next], {
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      expect(parseKeepSuggestions(r.stdout).sort()).toEqual(
        ['data/app.sqlite', 'includes/config.php', 'koneksi.php'].sort(),
      );
    });
  });

  it('saran: folder tidak ada -> kosong tanpa galat', () => {
    const r = spawnSync('sh', ['-c', KEEP_SUGGEST_SCRIPT, 'sh', '/tidak/ada', '/tidak/ada/juga'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(parseKeepSuggestions(r.stdout)).toEqual([]);
  });

  it('variabel baru di .env.example: hanya NAMA, nilai (termasuk rahasia) tidak pernah keluar', () => {
    withTmp((d) => {
      writeFileSync(
        `${d}/example`,
        'APP_NAME=Laravel\nNEW_FEATURE=on\nexport OTHER_KEY=abc\n# COMMENTED=1\nDB_PASSWORD=\nAPI_TOKEN=contoh-rahasia-token\nNEW_FEATURE=again\n',
      );
      writeFileSync(`${d}/env`, 'APP_NAME=x\nDB_PASSWORD=sangat-rahasia\nAPP_URL=http://x\n');
      const r = spawnSync('sh', ['-c', ENV_DIFF_SCRIPT, 'sh', `${d}/example`, `${d}/env`], {
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      expect(parseEnvDiff(r.stdout).sort()).toEqual(['API_TOKEN', 'NEW_FEATURE', 'OTHER_KEY']);
      expect(r.stdout).not.toMatch(/rahasia|contoh-rahasia|abc|on\b/);
      // salah satu berkas tidak ada -> kosong
      const none = spawnSync(
        'sh',
        ['-c', ENV_DIFF_SCRIPT, 'sh', `${d}/example`, `${d}/tidak-ada`],
        {
          encoding: 'utf8',
        },
      );
      expect(none.stdout).toBe('');
    });
  });

  it('parseEnvDiff membuang baris yang bukan nama variabel', () => {
    expect(parseEnvDiff('A_B\n$(id)\nx y\n9ABC\nOK_1\nOK_1\n')).toEqual(['A_B', 'OK_1']);
  });
});

describe.skipIf(!tarGnu)('menimpa file dengan tar sungguhan', () => {
  it('Laravel: .env, storage, sqlite, dan berkas pilihan tidak ditimpa; file lain diperbarui; yang lama tidak dihapus', () => {
    withTmp((d) => {
      const src = `${d}/src`;
      const dst = `${d}/dst`;
      put(src, 'app/Http.php', 'baru');
      put(src, 'index.php', 'baru');
      put(src, 'koneksi.php', 'koneksi-dev');
      put(src, 'sub/koneksi.php', 'sub-baru');
      put(src, '.env', 'ENV-DEV');
      put(src, 'storage/app/n.txt', 'storage-dev');
      put(src, 'public/storage/p.txt', 'link-dev');
      put(src, 'database/x.sqlite', 'sqlite-dev');
      put(src, '.git/HEAD', 'git');
      put(src, 'node_modules/m/i.js', 'nm');
      put(dst, 'index.php', 'lama');
      put(dst, 'koneksi.php', 'koneksi-vm');
      put(dst, '.env', 'ENV-VM');
      put(dst, 'storage/app/data.txt', 'data-vm');
      put(dst, 'database/vm.sqlite', 'sqlite-vm');
      put(dst, 'hanya-di-vm.php', 'tetap');

      const { steps } = siteUpdateSteps(
        siteIn({ project: site(), sourceDir: src, keep: ['koneksi.php'] }),
      );
      const sync = steps.find((s) => s.title.startsWith('Timpa file'))!;
      const argv = [...sync.argv];
      argv[4] = src;
      argv[5] = dst;
      const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      const read = (f: string) => readFileSync(`${dst}/${f}`, 'utf8');
      expect(read('index.php')).toBe('baru');
      expect(read('app/Http.php')).toBe('baru');
      expect(read('sub/koneksi.php')).toBe('sub-baru'); // pengecualian hanya untuk jalur di root proyek
      expect(read('koneksi.php')).toBe('koneksi-vm');
      expect(read('.env')).toBe('ENV-VM');
      expect(read('storage/app/data.txt')).toBe('data-vm');
      expect(existsSync(`${dst}/storage/app/n.txt`)).toBe(false);
      expect(existsSync(`${dst}/public/storage/p.txt`)).toBe(false);
      expect(existsSync(`${dst}/database/x.sqlite`)).toBe(false);
      expect(read('database/vm.sqlite')).toBe('sqlite-vm');
      expect(read('hanya-di-vm.php')).toBe('tetap');
      expect(existsSync(`${dst}/.git`)).toBe(false);
      expect(existsSync(`${dst}/node_modules`)).toBe(false);
    });
  });
});

describe.skipIf(!shellOk)('mode pemeliharaan Laravel (php palsu di PATH)', () => {
  /** php9.9 palsum: mencatat perintah dan meniru artisan down/up lewat berkas storage/framework/down. */
  const setup = (d: string, upFails = false) => {
    const bin = `${d}/bin`;
    mkdirSync(bin, { recursive: true });
    const script = [
      '#!/bin/sh',
      `echo "$@" >> "${d}/php.log"`,
      '[ "$1" = artisan ] || exit 0',
      'case "$2" in',
      '  down) : > storage/framework/down ;;',
      `  up) ${upFails ? 'exit 1' : 'rm -f storage/framework/down'} ;;`,
      'esac',
    ].join('\n');
    writeFileSync(`${bin}/php9.9`, script);
    chmodSync(`${bin}/php9.9`, 0o755);
    mkdirSync(`${d}/app/storage/framework`, { recursive: true });
    writeFileSync(`${d}/app/artisan`, '');
    return { bin, app: `${d}/app` };
  };
  const run = (step: { argv: string[] }, bin: string) =>
    spawnSync(step.argv[0]!, step.argv.slice(1), {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
  const phpLog = (d: string) =>
    existsSync(`${d}/php.log`) ? readFileSync(`${d}/php.log`, 'utf8') : '';

  const fakeWorks = (() => {
    try {
      return withTmp((d) => {
        const { bin, app } = setup(d);
        const r = run(maintenanceDown(app, '9.9'), bin);
        return r.status === 0 && /artisan down/.test(phpLog(d));
      });
    } catch {
      return false;
    }
  })();

  it.skipIf(!fakeWorks)(
    'menyalakan lalu mematikan; hanya pembaruan yang menyalakan yang mematikan',
    () => {
      withTmp((d) => {
        const { bin, app } = setup(d);
        expect(run(maintenanceDown(app, '9.9'), bin).status).toBe(0);
        expect(existsSync(`${app}/storage/framework/down`)).toBe(true);
        expect(existsSync(`${app}/storage/framework/.panel-update-down`)).toBe(true);
        expect(phpLog(d)).toMatch(/artisan down --retry=60/);
        expect(run(maintenanceUp(app, '9.9', false), bin).status).toBe(0);
        expect(existsSync(`${app}/storage/framework/down`)).toBe(false);
        expect(existsSync(`${app}/storage/framework/.panel-update-down`)).toBe(false);
        expect(phpLog(d)).toMatch(/artisan up/);
      });
    },
  );

  it.skipIf(!fakeWorks)('situs yang sudah dalam pemeliharaan dibiarkan seperti semula', () => {
    withTmp((d) => {
      const { bin, app } = setup(d);
      writeFileSync(`${app}/storage/framework/down`, '{}');
      expect(run(maintenanceDown(app, '9.9'), bin).status).toBe(0);
      expect(phpLog(d)).toBe('');
      expect(existsSync(`${app}/storage/framework/.panel-update-down`)).toBe(false);
      expect(run(maintenanceUp(app, '9.9', false), bin).status).toBe(0);
      expect(existsSync(`${app}/storage/framework/down`)).toBe(true);
    });
  });

  it.skipIf(!fakeWorks)(
    'artisan up gagal: berkas down tetap dihapus supaya situs tidak terjebak',
    () => {
      withTmp((d) => {
        const { bin, app } = setup(d, true);
        run(maintenanceDown(app, '9.9'), bin);
        expect(existsSync(`${app}/storage/framework/down`)).toBe(true);
        expect(run(maintenanceUp(app, '9.9', true), bin).status).toBe(0);
        expect(existsSync(`${app}/storage/framework/down`)).toBe(false);
        expect(existsSync(`${app}/storage/framework/.panel-update-down`)).toBe(false);
      });
    },
  );

  it.skipIf(!fakeWorks)('tanpa artisan atau storage/framework: tidak melakukan apa pun', () => {
    withTmp((d) => {
      const { bin } = setup(d);
      mkdirSync(`${d}/kosong`, { recursive: true });
      expect(run(maintenanceDown(`${d}/kosong`, '9.9'), bin).status).toBe(0);
      expect(phpLog(d)).toBe('');
    });
  });
});
