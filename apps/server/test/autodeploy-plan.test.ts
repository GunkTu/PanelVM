import { describe, expect, it } from 'vitest';
import { analyzeSnapshot, type Snapshot } from '../src/modules/autodeploy/detect.js';
import { installSteps, planDeploy, type VmState } from '../src/modules/autodeploy/plan.js';
import type { ItemId } from '../src/modules/software/catalog.js';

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

interface VmOpts {
  installed?: ItemId[];
  unavailable?: ItemId[];
  /** PHP terpasang: versi -> modul termuat. */
  php?: Record<string, string[]>;
  /** Versi PHP yang ada di repositori OS (belum tentu terpasang). */
  phpInRepo?: string[];
  repoInstalled?: boolean;
  nodeVersion?: string | null;
  nodeCandidate?: string | null;
  pythonVersion?: string | null;
  osId?: string;
}

function vm(o: VmOpts = {}): VmState {
  const installed = new Set(o.installed ?? []);
  const unavailable = new Set(o.unavailable ?? []);
  const phpVersions = new Set([...Object.keys(o.php ?? {}), ...(o.phpInRepo ?? [])]);
  const supported = (o.osId ?? 'debian') === 'debian' || o.osId === 'ubuntu';
  const os = {
    id: o.osId ?? 'debian',
    versionId: '12',
    codename: 'bookworm',
    pretty: 'Debian GNU/Linux 12 (bookworm)',
    supported,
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
        candidate: id === 'nodejs' ? (o.nodeCandidate ?? '18.19.0+dfsg-6') : '1.0',
        available: !unavailable.has(id),
      })),
      php: {
        repoInstalled: o.repoInstalled ?? false,
        repoNeedsFix: false,
        versions: [...phpVersions].map((version) => ({
          version,
          installed: version in (o.php ?? {}),
          candidate: '1',
        })),
      },
      postgres: { versions: [] },
    },
    phpModules: Object.fromEntries(
      Object.entries(o.php ?? {}).map(([v, mods]) => [v, mods.map((m) => m.toLowerCase())]),
    ),
    nodeVersion: o.nodeVersion ?? null,
    pythonVersion: o.pythonVersion ?? null,
  };
}

const laravel = (extra: Record<string, unknown> = {}, env = 'DB_CONNECTION=mysql\n') =>
  analyzeSnapshot(
    snap({
      files: {
        'composer.json': json({
          require: { php: '^8.2', 'laravel/framework': '^11.0', ...extra },
        }),
        '.env.example': env,
      },
      markers: ['artisan'],
    }),
  );

const express = () =>
  analyzeSnapshot(
    snap({
      files: {
        'package.json': json({
          dependencies: { express: '^4' },
          scripts: { start: 'node server.js' },
        }),
      },
      markers: ['package-lock.json'],
    }),
  );

const django = () =>
  analyzeSnapshot(
    snap({
      files: {
        'requirements.txt': 'Django>=4.2\ngunicorn\nmysqlclient\n',
        'manage.py': '#!/usr/bin/env python',
      },
      wsgi: ['./mysite/wsgi.py'],
    }),
  );

const OK_PHP = ['mbstring', 'xml', 'curl', 'zip', 'pdo_mysql', 'mysqli', 'bcmath', 'intl', 'gd'];

describe('planDeploy: data awal (db:seed)', () => {
  const withSeeder = (body: string, env = 'DB_CONNECTION=mysql\n', markers: string[] = []) =>
    analyzeSnapshot(
      snap({
        files: {
          'composer.json': json({ require: { 'laravel/framework': '^11.0' } }),
          '.env.example': env,
          'database/seeders/DatabaseSeeder.php': `<?php\nclass DatabaseSeeder {\n  public function run(): void {\n    ${body}\n  }\n}\n`,
        },
        markers: ['artisan', ...markers],
      }),
    );
  const plan = (a: ReturnType<typeof withSeeder>, c: Record<string, unknown> = {}) =>
    planDeploy(a, vm({ phpInRepo: ['8.2'] }), { domain: 'app.test', ...c });

  it('seeder buatan sendiri: ditawarkan dan menyala; bisa dimatikan', () => {
    const a = withSeeder('$this->call(RoleSeeder::class);');
    expect(plan(a).chosen.seed).toBe(true);
    expect(plan(a).seed).toEqual({ offered: true, note: null });
    expect(plan(a).steps.join(' ')).toContain('db:seed');
    expect(plan(a, { seed: false }).chosen.seed).toBe(false);
  });

  it('seeder bawaan (akun uji berpassword umum): mati kecuali dicentang', () => {
    const a = withSeeder("User::factory()->create(['email' => 'test@example.com']);");
    expect(plan(a).chosen.seed).toBe(false);
    expect(plan(a).seed.note).toContain('password');
    expect(plan(a, { seed: true }).chosen.seed).toBe(true);
  });

  it('tanpa migrasi tidak ada seed walau dipaksa; SQLite bawaan tidak otomatis', () => {
    const a = withSeeder('$this->call(RoleSeeder::class);');
    const off = plan(a, { createDb: false, seed: true });
    expect(off.chosen.seed).toBe(false);
    expect(off.seed.offered).toBe(false);
    const lite = withSeeder('$this->call(A::class);', 'DB_CONNECTION=sqlite\n', [
      'database/database.sqlite',
    ]);
    expect(plan(lite).chosen.seed).toBe(false);
    expect(plan(lite).seed.offered).toBe(true);
  });
});

describe('planDeploy: Laravel', () => {
  it('VM kosong: memasang web server, PHP, composer, MariaDB dan alat dasar', () => {
    const a = laravel();
    const p = planDeploy(a, vm({ phpInRepo: ['8.2'] }), { domain: 'app.test' });
    expect(p.blockers).toEqual([]);
    const items = p.installs.map((i) => i.item);
    expect(items).toEqual(expect.arrayContaining(['base-tools', 'nginx', 'php', 'composer']));
    expect(items).toContain('mariadb');
    expect(p.chosen.phpVersion).toBe('8.2');
    expect(p.chosen.webServer).toBe('nginx');
    expect(p.domain).toBe('required');
    expect(p.chosen).toMatchObject({ migrate: true, optimize: true, createDb: true });
    expect(p.deps.find((d) => d.id === 'php')?.state).toBe('install');
  });

  it('semua sudah terpasang: tidak ada yang dipasang', () => {
    const a = laravel();
    const p = planDeploy(
      a,
      vm({
        installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb'],
        php: { '8.2': OK_PHP },
        phpInRepo: ['8.2'],
      }),
      { domain: 'app.test' },
    );
    expect(p.blockers).toEqual([]);
    expect(p.installs).toEqual([]);
    expect(p.phpExtras).toEqual([]);
    expect(p.deps.every((d) => d.state === 'ok')).toBe(true);
  });

  it('versi PHP yang cocok sudah terpasang dipilih lebih dulu daripada yang baru', () => {
    const a = laravel();
    const p = planDeploy(
      a,
      vm({
        installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb'],
        php: { '8.2': OK_PHP },
        phpInRepo: ['8.2', '8.3'],
      }),
      { domain: 'app.test' },
    );
    expect(p.chosen.phpVersion).toBe('8.2');
    expect(p.installs).toEqual([]);
  });

  it('ekstensi PHP yang belum termuat ditambahkan sebagai langkah toleran-gagal', () => {
    const a = laravel({ 'ext-gmp': '*', 'ext-soap': '*' });
    const s = vm({
      installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb'],
      php: { '8.2': OK_PHP },
    });
    const p = planDeploy(a, s, { domain: 'app.test' });
    expect(p.phpExtras.sort()).toEqual(['gmp', 'soap']);
    const steps = installSteps(p, s);
    const ext = steps.filter((x) => x.title.startsWith('Pasang ekstensi PHP'));
    expect(ext).toHaveLength(2);
    expect(ext.every((x) => x.tolerateFail === true)).toBe(true);
    expect(ext.map((x) => x.argv.join(' ')).join('\n')).toContain('php8.2-gmp');
  });

  it('PHP yang tidak ada di repositori OS memicu repositori tambahan', () => {
    const a = laravel({ php: '^8.3' });
    const p = planDeploy(a, vm({ phpInRepo: ['8.2'] }), { domain: 'app.test' });
    expect(p.blockers).toEqual([]);
    expect(p.chosen.phpVersion).toBe('8.3');
    expect(p.installs.map((i) => i.item)).toContain('php-repo');
    expect(p.deps.find((d) => d.id === 'php-repo')?.state).toBe('install');
  });

  it('versi pilihan pengguna dihormati bila kompatibel, selain itu diabaikan', () => {
    const a = laravel({ php: '>=8.1', 'laravel/framework': '^10.0' });
    const s = vm({ phpInRepo: ['8.1', '8.2', '8.3'] });
    expect(planDeploy(a, s, { domain: 'a.test', phpVersion: '8.1' }).chosen.phpVersion).toBe('8.1');
    expect(planDeploy(a, s, { domain: 'a.test', phpVersion: '7.4' }).chosen.phpVersion).not.toBe(
      '7.4',
    );
  });

  it('Nginx dan Apache sama-sama ada: butuh pilihan, lalu menurut pilihan', () => {
    const a = laravel();
    const s = vm({
      installed: ['nginx', 'apache', 'base-tools'],
      phpInRepo: ['8.2'],
    });
    const none = planDeploy(a, s, { domain: 'a.test' });
    expect(none.needWebServerChoice).toBe(true);
    expect(none.chosen.webServer).toBeNull();
    const picked = planDeploy(a, s, { domain: 'a.test', webServer: 'apache' });
    expect(picked.chosen.webServer).toBe('apache');
  });

  it('hanya Apache terpasang: memakai Apache dan tidak memasang Nginx', () => {
    const p = planDeploy(
      laravel(),
      vm({ installed: ['apache', 'base-tools'], phpInRepo: ['8.2'] }),
      {
        domain: 'a.test',
      },
    );
    expect(p.chosen.webServer).toBe('apache');
    expect(p.installs.map((i) => i.item)).not.toContain('nginx');
  });

  it('SQLite: tidak memasang database, migrasi tetap jalan, createDb mati', () => {
    const a = laravel({}, 'DB_CONNECTION=sqlite\n');
    const p = planDeploy(a, vm({ phpInRepo: ['8.2'] }), { domain: 'a.test' });
    expect(p.installs.map((i) => i.item)).not.toContain('mariadb');
    expect(p.chosen.createDb).toBe(false);
    expect(p.chosen.migrate).toBe(true);
  });

  it('pilihan migrate/optimize/createDb dari pengguna dihormati', () => {
    const p = planDeploy(laravel(), vm({ phpInRepo: ['8.2'] }), {
      domain: 'a.test',
      migrate: false,
      optimize: false,
      createDb: false,
    });
    expect(p.chosen).toMatchObject({ migrate: false, optimize: false, createDb: false });
    expect(p.warnings.join(' ')).toMatch(/migrasi dilewati/i);
  });

  it('Redis di contoh .env memasang Redis dan ekstensi redis', () => {
    const a = laravel({}, 'DB_CONNECTION=mysql\nCACHE_DRIVER=redis\n');
    const p = planDeploy(a, vm({ phpInRepo: ['8.2'] }), { domain: 'a.test' });
    expect(p.installs.map((i) => i.item)).toContain('redis');
    expect(p.phpExtras).toContain('redis');
  });

  it('OS tidak didukung: diblokir dengan pesan jelas', () => {
    const p = planDeploy(laravel(), vm({ osId: 'alpine' }), { domain: 'a.test' });
    expect(p.blockers.join(' ')).toMatch(/belum didukung/);
  });

  it('item yang tidak tersedia di repositori memblokir rencana', () => {
    const p = planDeploy(laravel(), vm({ unavailable: ['mariadb'], phpInRepo: ['8.2'] }), {
      domain: 'a.test',
    });
    expect(p.blockers.join(' ')).toMatch(/MariaDB tidak tersedia/);
  });

  it('build frontend: Node lama membatalkan build dengan peringatan, Node baru memasang/menjalankan', () => {
    const a = laravel({}, 'DB_CONNECTION=mysql\n');
    // analisis Laravel + Vite
    const withVite = analyzeSnapshot(
      snap({
        files: {
          'composer.json': json({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }),
          'package.json': json({
            devDependencies: { vite: '^5' },
            scripts: { build: 'vite build' },
          }),
          '.env.example': 'DB_CONNECTION=mysql\n',
        },
        markers: ['artisan', 'package-lock.json'],
      }),
    );
    expect(a.php?.frontendBuild).toBe(false);
    expect(withVite.php?.frontendBuild).toBe(true);
    const old = planDeploy(withVite, vm({ phpInRepo: ['8.2'], nodeVersion: '16.20.0' }), {
      domain: 'a.test',
    });
    expect(old.chosen.buildFrontend).toBe(false);
    expect(old.warnings.join(' ')).toMatch(/terlalu lama untuk Vite/);
    const fresh = planDeploy(withVite, vm({ phpInRepo: ['8.2'], nodeVersion: '20.11.1' }), {
      domain: 'a.test',
    });
    expect(fresh.chosen.buildFrontend).toBe(true);
    const off = planDeploy(withVite, vm({ phpInRepo: ['8.2'], nodeVersion: '20.11.1' }), {
      domain: 'a.test',
      buildFrontend: false,
    });
    expect(off.chosen.buildFrontend).toBe(false);
  });

  it('source bermasalah: tidak menyusun rencana, masalah menjadi pemblokir', () => {
    const a = analyzeSnapshot(snap({ files: {}, markers: [] }));
    const p = planDeploy(a, vm(), { domain: 'a.test' });
    expect(p.blockers.length).toBeGreaterThan(0);
    expect(p.installs).toEqual([]);
  });
});

describe('planDeploy: Node.js dan Python', () => {
  it('Express tanpa domain: domain opsional, tanpa web server', () => {
    const p = planDeploy(express(), vm(), { domain: null });
    expect(p.blockers).toEqual([]);
    expect(p.domain).toBe('optional');
    expect(p.chosen.webServer).toBeNull();
    const items = p.installs.map((i) => i.item);
    expect(items).toContain('nodejs');
    expect(items).not.toContain('nginx');
    expect(p.steps.join(' ')).toMatch(/127\.0\.0\.1/);
  });

  it('Express dengan domain: memakai Nginx (dipasang bila belum ada)', () => {
    const p = planDeploy(express(), vm(), { domain: 'api.test' });
    expect(p.chosen.webServer).toBe('nginx');
    expect(p.installs.map((i) => i.item)).toContain('nginx');
  });

  it('Express dengan domain tetapi hanya Apache: diblokir (proxy lewat Nginx)', () => {
    const p = planDeploy(express(), vm({ installed: ['apache'] }), { domain: 'api.test' });
    expect(p.blockers.join(' ')).toMatch(/Nginx/);
  });

  it('Nginx dan Apache sama-sama ada untuk aplikasi: tidak perlu memilih, pakai Nginx', () => {
    const p = planDeploy(express(), vm({ installed: ['apache', 'nginx'] }), { domain: 'api.test' });
    expect(p.needWebServerChoice).toBe(false);
    expect(p.chosen.webServer).toBe('nginx');
    expect(p.blockers).toEqual([]);
  });

  it('Node yang terpasang terlalu lama mengeluarkan peringatan', () => {
    const a = analyzeSnapshot(
      snap({
        files: {
          'package.json': json({
            dependencies: { express: '^4' },
            scripts: { start: 'node server.js' },
            engines: { node: '>=20' },
          }),
        },
      }),
    );
    const p = planDeploy(a, vm({ installed: ['nodejs'], nodeVersion: '18.19.0' }), {
      domain: null,
    });
    expect(p.warnings.join(' ')).toMatch(/Node\.js >=20/);
    expect(p.blockers).toEqual([]);
  });

  it('Python/Django: memasang python, pustaka sistem untuk mysqlclient', () => {
    const p = planDeploy(django(), vm(), { domain: null });
    expect(p.blockers).toEqual([]);
    expect(p.installs.map((i) => i.item)).toContain('python');
    expect(p.aptExtras.length).toBeGreaterThan(0);
    const s = vm();
    const steps = installSteps(p, s);
    // setiap argumen apt tetap berupa nama paket valid (tanpa spasi/metakarakter)
    for (const st of steps) for (const arg of st.argv) expect(arg).not.toMatch(/[;&|`$<>\s]/);
  });

  it('situs statis butuh domain dan web server saja', () => {
    const a = analyzeSnapshot(
      snap({ files: { 'index.html': '<html></html>' }, markers: ['index.html'] }),
    );
    const p = planDeploy(a, vm(), { domain: 'x.test' });
    expect(p.domain).toBe('required');
    expect(p.installs.map((i) => i.item).sort()).toEqual(['base-tools', 'nginx']);
  });
});

describe('installSteps', () => {
  it('apt-get update hanya dijalankan sekali walau banyak item', () => {
    const s = vm({ phpInRepo: ['8.2'] });
    const p = planDeploy(laravel(), s, { domain: 'a.test' });
    const steps = installSteps(p, s);
    const updates = steps.filter((x) => x.argv.join(' ').includes('apt-get update'));
    expect(updates.length).toBeLessThanOrEqual(1);
    expect(steps.length).toBeGreaterThan(0);
  });

  it('rencana tanpa pemasangan menghasilkan nol langkah', () => {
    const s = vm({
      installed: ['base-tools', 'nginx', 'php', 'composer', 'mariadb'],
      php: { '8.2': OK_PHP },
    });
    const p = planDeploy(laravel(), s, { domain: 'a.test' });
    expect(installSteps(p, s)).toEqual([]);
  });
});
