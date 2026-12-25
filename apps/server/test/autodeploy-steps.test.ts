import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appSteps,
  NGINX_STOCK_AVAILABLE,
  NGINX_STOCK_ENABLED,
  phpFinishSteps,
  siteCopySteps,
  siteInfraSteps,
  staticBuildSteps,
  STAGE_RE,
  stageDirOf,
  writeFileSteps,
} from '../src/modules/autodeploy/steps.js';

const cmd = (s: { argv: string[] }) => s.argv.join(' ');
const idx = (steps: { title: string; argv: string[] }[], re: RegExp) =>
  steps.findIndex((s) => re.test(`${s.title} ${cmd(s)}`));

describe('siteInfraSteps', () => {
  it('Nginx: konfigurasi ditulis lewat stdin, diuji dengan rollback, lalu dimuat ulang', () => {
    const steps = siteInfraSteps({
      domain: 'blog.contoh.com',
      kind: 'laravel',
      phpVersion: '8.2',
      server: 'nginx',
      docRootRel: null,
    });
    const tee = steps.find((s) => s.argv[0] === 'tee')!;
    expect(tee.argv).toContain('/etc/nginx/sites-available/blog.contoh.com.conf');
    expect(tee.stdin).toContain('server_name blog.contoh.com;');
    expect(tee.stdin).toContain('root /var/www/blog.contoh.com/public;');
    expect(tee.stdin).toContain('php8.2-fpm.sock');
    expect(tee.hideCommand).toBe(true);
    const test = steps.find((s) => s.title.startsWith('Uji konfigurasi'))!;
    expect(test.argv.join(' ')).toContain('rm -f -- "$en" "$av"');
    expect(test.argv.slice(-2)).toEqual(['nginx', '-t']);
    // urutan: periksa konflik -> folder -> konfigurasi -> aktifkan -> uji -> muat ulang
    const order = [
      /belum ada konfigurasi/,
      /Siapkan folder situs/,
      /Tulis konfigurasi/,
      /Aktifkan situs/,
      /Uji konfigurasi/,
      /Muat ulang/,
    ];
    const at = order.map((re) => idx(steps, re));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(at.every((i) => i >= 0)).toBe(true);
    // tidak ada Apache modul untuk Nginx
    expect(steps.some((s) => s.argv[0] === 'a2enmod')).toBe(false);
  });

  it('Apache: modul diaktifkan lebih dulu; situs statis tidak memeriksa PHP-FPM', () => {
    const steps = siteInfraSteps({
      domain: 'statis.contoh.com',
      kind: 'static',
      phpVersion: null,
      server: 'apache',
      docRootRel: 'dist',
    });
    expect(steps.some((s) => s.argv[0] === 'a2enmod')).toBe(true);
    expect(steps.some((s) => /PHP-FPM/.test(s.title))).toBe(false);
    expect(steps.find((s) => s.argv[0] === 'mkdir')!.argv).toContain(
      '/var/www/statis.contoh.com/dist',
    );
  });

  it('domain tidak valid ditolak sebelum menyusun perintah apa pun', () => {
    for (const d of ['a b.com', 'x;id.com', '../etc.com', 'UPPER.com', "a'b.com"])
      expect(() =>
        siteInfraSteps({
          domain: d,
          kind: 'static',
          phpVersion: null,
          server: 'nginx',
          docRootRel: null,
        }),
      ).toThrow();
  });
});

describe('siteInfraSteps: situs utama (default_server)', () => {
  const base = {
    domain: 'blog.contoh.com',
    kind: 'laravel' as const,
    phpVersion: '8.2',
    docRootRel: null,
  };
  const mainStep = (steps: ReturnType<typeof siteInfraSteps>) =>
    steps.find((s) => s.title.startsWith('Jadikan situs utama'));

  it('Nginx + makeDefault: konfigurasi memakai default_server dan langkah uji melepas halaman bawaan', () => {
    const steps = siteInfraSteps({ ...base, server: 'nginx', makeDefault: true });
    expect(steps.find((s) => s.argv[0] === 'tee')!.stdin).toContain('listen 80 default_server;');
    const m = mainStep(steps)!;
    expect(m.argv.slice(4, 8)).toEqual([
      '/etc/nginx/sites-enabled/blog.contoh.com.conf',
      '/etc/nginx/sites-available/blog.contoh.com.conf',
      NGINX_STOCK_ENABLED,
      NGINX_STOCK_AVAILABLE,
    ]);
    expect(m.argv.slice(-2)).toEqual(['nginx', '-t']);
    // menggantikan langkah uji biasa, bukan menambah; urutan tetap: tulis -> aktifkan -> uji -> muat ulang
    expect(steps.some((s) => s.title.startsWith('Uji konfigurasi'))).toBe(false);
    const at = [/Tulis konfigurasi/, /Aktifkan situs/, /Jadikan situs utama/, /Muat ulang/].map(
      (re) => idx(steps, re),
    );
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('tanpa makeDefault, atau dengan Apache, tidak ada default_server dan halaman bawaan tidak disentuh', () => {
    for (const input of [
      { ...base, server: 'nginx' as const },
      { ...base, server: 'nginx' as const, makeDefault: false },
      { ...base, server: 'apache' as const, makeDefault: true },
    ]) {
      const steps = siteInfraSteps(input);
      expect(mainStep(steps)).toBeUndefined();
      expect(steps.find((s) => s.argv[0] === 'tee')!.stdin).not.toContain('default_server');
      expect(JSON.stringify(steps)).not.toContain(NGINX_STOCK_ENABLED);
    }
  });

  describe('skrip uji dijalankan sungguhan di shell', () => {
    const script = (() => {
      const m = mainStep(siteInfraSteps({ ...base, server: 'nginx', makeDefault: true }))!;
      return m.argv[2]!;
    })();
    const symlinks = (() => {
      const d = mkdtempSync(join(tmpdir(), 'sl-'));
      try {
        writeFileSync(join(d, 't'), 'x');
        symlinkSync(join(d, 't'), join(d, 'l'));
        return lstatSync(join(d, 'l')).isSymbolicLink();
      } catch {
        return false;
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    })();
    // Windows tanpa hak symlink: halaman bawaan dibuat berkas biasa dan pengecekan -L diganti -e (logika lain sama).
    const runnable = symlinks ? script : script.replace('[ -L "$stk" ]', '[ -e "$stk" ]');

    const run = (testCmd: string[], stock: boolean) => {
      const d = mkdtempSync(join(tmpdir(), 'main-'));
      const f = (n: string) => join(d, n);
      writeFileSync(f('av'), 'conf-baru');
      writeFileSync(f('en'), 'conf-baru');
      writeFileSync(f('stkav'), 'halaman-bawaan');
      if (stock) {
        if (symlinks) symlinkSync(f('stkav'), f('stk'));
        else writeFileSync(f('stk'), 'halaman-bawaan');
      }
      const r = spawnSync(
        'sh',
        ['-c', runnable, 'sh', f('en'), f('av'), f('stk'), f('stkav'), ...testCmd],
        {
          encoding: 'utf8',
        },
      );
      const out = {
        status: r.status,
        stderr: r.stderr,
        en: existsSync(f('en')),
        av: existsSync(f('av')),
        stk: existsSync(f('stk')),
        stkIsLink:
          stock && symlinks && existsSync(f('stk')) ? lstatSync(f('stk')).isSymbolicLink() : null,
        stkav: existsSync(f('stkav')),
      };
      rmSync(d, { recursive: true, force: true });
      return out;
    };

    it('mengandung pengecekan symlink persis satu kali (dasar penyesuaian di atas)', () => {
      expect(script.split('[ -L "$stk" ]')).toHaveLength(2);
    });

    it('uji lolos: halaman bawaan terlepas, konfigurasi baru dipertahankan', () => {
      const r = run(['true'], true);
      expect(r).toMatchObject({ status: 0, en: true, av: true, stk: false, stkav: true });
    });

    it('uji ditolak: konfigurasi baru dibuang, halaman bawaan dipulihkan, galat menjelaskan langkah berikutnya', () => {
      const r = run(['false'], true);
      expect(r).toMatchObject({ status: 1, en: false, av: false, stk: true, stkav: true });
      if (symlinks) expect(r.stkIsLink).toBe(true);
      expect(r.stderr).toContain('Hapus centang');
      expect(r.stderr).toContain('Jadikan situs utama');
    });

    it('tanpa halaman bawaan di VM: tidak membuat apa pun yang tidak ada, baik lolos maupun ditolak', () => {
      expect(run(['true'], false)).toMatchObject({ status: 0, stk: false, en: true });
      expect(run(['false'], false)).toMatchObject({ status: 1, stk: false, en: false, av: false });
    });
  });
});

describe('siteCopySteps dan phpFinishSteps', () => {
  it('salinan tidak membawa .env, .git, dan node_modules; Laravel menyiapkan .env dari contoh dengan izin 640', () => {
    const steps = siteCopySteps({
      domain: 'blog.contoh.com',
      sourceDir: '/var/www/.panel-autodeploy-0123456789ab/src',
      laravel: true,
    });
    const sync = steps[0]!;
    expect(sync.argv).toEqual(
      expect.arrayContaining(['--exclude=./.env', '--exclude=./.git', '--exclude=./node_modules']),
    );
    expect(idx(steps, /\.env\.example/)).toBeGreaterThan(0);
    expect(idx(steps, /chmod 640 \.env/)).toBeGreaterThan(idx(steps, /\.env\.example/));
    expect(siteCopySteps({ domain: 'a.contoh.com', sourceDir: '/x', laravel: false })).toHaveLength(
      1,
    );
  });

  it('urutan Laravel: composer -> build -> key -> migrate -> optimize -> pemilik -> FPM', () => {
    const steps = phpFinishSteps({
      domain: 'blog.contoh.com',
      kind: 'laravel',
      phpVersion: '8.2',
      composer: true,
      frontendBuild: true,
      sqlite: false,
      migrate: true,
      optimize: true,
    });
    const last = (re: RegExp) => steps.findLastIndex((s) => re.test(`${s.title} ${cmd(s)}`));
    const at = [
      idx(steps, /Composer install/),
      idx(steps, /npm run build/),
      idx(steps, /APP_KEY/),
      idx(steps, /storage/),
      idx(steps, /migrasi/),
      idx(steps, /Cache konfigurasi/),
      last(/pemilik file/),
      idx(steps, /PHP-FPM/),
    ];
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // build dijalankan sebagai www-data (bukan root) dan node_modules dibersihkan sesudahnya
    const build = steps.find((s) => /npm run build/.test(s.title))!;
    expect(cmd(build)).toContain('runuser -u www-data');
    expect(idx(steps, /Hapus node_modules/)).toBeGreaterThan(idx(steps, /npm run build/));
  });

  it('seed: setelah migrasi, sebelum cache; gagalnya tidak menggagalkan deploy', () => {
    const base = {
      domain: 'a.contoh.com',
      kind: 'laravel' as const,
      phpVersion: '8.3',
      composer: true,
      frontendBuild: false,
      sqlite: false,
      migrate: true,
      optimize: true,
      seed: true,
    };
    const plain = phpFinishSteps(base);
    const seedAt = idx(plain, /db:seed/);
    expect(seedAt).toBeGreaterThan(idx(plain, /migrasi/));
    expect(seedAt).toBeLessThan(idx(plain, /Cache konfigurasi/));
    expect(plain[seedAt]!.tolerateFail).toBe(true);
    expect(idx(plain, /paket dev/)).toBe(-1);

    const dev = phpFinishSteps({ ...base, seedNeedsDev: true });
    const install = idx(dev, /dengan paket dev/);
    const remove = idx(dev, /Lepas lagi paket dev/);
    expect(install).toBeGreaterThan(idx(dev, /migrasi/));
    expect(idx(dev, /db:seed/)).toBeGreaterThan(install);
    expect(remove).toBeGreaterThan(idx(dev, /db:seed/));
    expect(cmd(dev[install]!)).not.toContain('--no-dev');
    expect(cmd(dev[remove]!)).toContain('--no-dev');
    // paket dev tidak boleh tertinggal diam-diam
    expect(dev[remove]!.tolerateFail).toBeFalsy();
  });

  it('tanpa build/migrasi: langkah itu tidak ada; SQLite menyiapkan berkas sebelum migrasi', () => {
    const none = phpFinishSteps({
      domain: 'a.contoh.com',
      kind: 'php',
      phpVersion: '8.3',
      composer: false,
      frontendBuild: false,
      sqlite: false,
      migrate: false,
      optimize: false,
    });
    expect(idx(none, /npm|artisan|APP_KEY|migrasi/i)).toBe(-1);
    const sqlite = phpFinishSteps({
      domain: 'a.contoh.com',
      kind: 'laravel',
      phpVersion: '8.3',
      composer: true,
      frontendBuild: false,
      sqlite: true,
      migrate: true,
      optimize: false,
    });
    expect(idx(sqlite, /SQLite/)).toBeGreaterThan(-1);
    expect(idx(sqlite, /SQLite/)).toBeLessThan(idx(sqlite, /migrasi/));
  });
});

describe('staticBuildSteps', () => {
  it('build sebagai www-data, memeriksa index.html di folder keluaran, lalu membersihkan', () => {
    const steps = staticBuildSteps({
      domain: 'web.contoh.com',
      outDir: 'dist',
      hasBuild: true,
      install: 'npm ci --no-audit --no-fund',
    });
    expect(idx(steps, /npm ci/)).toBeLessThan(idx(steps, /npm run build/));
    const check = steps.find((s) => s.title === 'Periksa hasil build')!;
    expect(check.argv).toContain('/var/www/web.contoh.com/dist');
    expect(idx(steps, /Hapus node_modules/)).toBeGreaterThan(idx(steps, /Periksa hasil build/));
    expect(cmd(steps.find((s) => /npm ci/.test(s.title))!)).toContain('runuser -u www-data');
  });
});

describe('appSteps', () => {
  const base = {
    name: 'toko',
    domain: null as string | null,
    root: '/var/www/toko',
    runtime: 'node' as const,
    command: 'npm run start',
    port: 3001,
    sourceDir: '/var/www/.panel-autodeploy-0123456789ab/src',
    keepGit: false,
    setup: ['npm ci --no-audit --no-fund', 'npm run build'],
    venv: false,
    envContent: 'API_KEY="rahasia"\n',
    shim: null,
  };

  it('.env hanya lewat stdin (perintah tersembunyi), izin 600, ditulis sebelum setup; unit setelah setup', () => {
    const steps = appSteps(base);
    const env = steps.find((s) => s.argv[0] === 'tee' && s.argv.includes('/var/www/toko/.env'))!;
    expect(env.stdin).toBe('API_KEY="rahasia"\n');
    expect(env.hideCommand).toBe(true);
    // rahasia tidak muncul di argv langkah mana pun
    expect(steps.some((s) => cmd(s).includes('rahasia'))).toBe(false);
    expect(idx(steps, /chmod 600/)).toBeGreaterThan(-1);
    expect(idx(steps, /Atur pemilik file/)).toBeGreaterThan(idx(steps, /chmod 600/));
    expect(idx(steps, /npm ci/)).toBeGreaterThan(idx(steps, /Atur pemilik file/));
    expect(idx(steps, /Tulis unit systemd/)).toBeGreaterThan(idx(steps, /npm run build/));
    expect(idx(steps, /Periksa aplikasi berjalan/)).toBeGreaterThan(
      idx(steps, /Jalankan aplikasi/),
    );
    // tanpa domain: tidak ada Nginx
    expect(steps.some((s) => cmd(s).includes('nginx'))).toBe(false);
    expect(steps[1]!.argv).toContain('--exclude=./.git');
  });

  it('dengan domain: proxy Nginx ditulis dan diuji dengan rollback; Git dipertahankan bila dari Git', () => {
    const steps = appSteps({ ...base, domain: 'api.contoh.com', keepGit: true, envContent: '' });
    const proxy = steps.find((s) => s.argv[0] === 'tee' && s.stdin?.includes('proxy_pass'))!;
    expect(proxy.stdin).toContain('server_name api.contoh.com;');
    expect(proxy.stdin).toContain('127.0.0.1:3001');
    expect(cmd(steps.find((s) => s.title === 'Uji konfigurasi Nginx')!)).toContain('rm -f');
    expect(steps[1]!.argv).not.toContain('--exclude=./.git');
    // tanpa isi env: berkas .env tidak ditulis
    expect(steps.some((s) => s.argv.includes('/var/www/toko/.env'))).toBe(false);
  });

  it('Python: virtualenv dibuat sebelum setup, pembungkus ditulis lewat stdin', () => {
    const steps = appSteps({
      ...base,
      runtime: 'python',
      command: 'venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 panelvm_wsgi:application',
      setup: ['venv/bin/pip install --no-input --disable-pip-version-check -r requirements.txt'],
      venv: true,
      shim: {
        file: 'panelvm_wsgi.py',
        content: 'from app import create_app\napplication = create_app()\n',
      },
    });
    expect(idx(steps, /venv$|-m venv/)).toBeGreaterThan(-1);
    expect(idx(steps, /python3 -m venv/)).toBeLessThan(idx(steps, /pip install/));
    const shim = steps.find((s) => s.argv.includes('/var/www/toko/panelvm_wsgi.py'))!;
    expect(shim.stdin).toContain('create_app');
    const unit = steps.find((s) => s.title === 'Tulis unit systemd')!;
    expect(unit.stdin).toContain('ExecStart=/usr/bin/env venv/bin/gunicorn --bind 127.0.0.1:3001');
    expect(unit.stdin).not.toContain('NODE_ENV');
  });
});

describe('writeFileSteps dan staging', () => {
  it('isi berkas lewat stdin dan tidak dicetak; izin diatur', () => {
    const [w, m] = writeFileSteps('/var/www/a/.env', 'X=1\n', '640', 'tulis');
    expect(w!.stdin).toBe('X=1\n');
    expect(w!.hideCommand).toBe(true);
    expect(m!.argv).toEqual(['chmod', '640', '--', '/var/www/a/.env']);
  });

  it('pola folder staging ketat (hanya buatan panel)', () => {
    expect(STAGE_RE.test(stageDirOf('0123456789ab'))).toBe(true);
    for (const bad of [
      '/var/www',
      '/var/www/.panel-autodeploy-0123456789ab/../x',
      '/var/www/.panel-autodeploy-XYZ',
      '/tmp/.panel-autodeploy-0123456789ab',
      '/var/www/.panel-autodeploy-0123456789ab/src',
    ])
      expect(STAGE_RE.test(bad), bad).toBe(false);
  });
});
