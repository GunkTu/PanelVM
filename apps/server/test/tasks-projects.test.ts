import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  envFileContent,
  envFileOk,
  parseSetup,
  serializeSetup,
  systemdUnit,
} from '../src/modules/tasks/spec.js';
import { parseInspect } from '../src/modules/tasks/routes.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

describe('envFileContent', () => {
  it('menulis KEY="nilai" dengan escape; nilai rahasia dengan karakter khusus aman', () => {
    expect(
      envFileContent([
        { key: 'DB_PASSWORD', value: 'a"b\\c$d' },
        { key: 'APP_NAME', value: 'Toko Saya' },
      ]),
    ).toBe('DB_PASSWORD="a\\"b\\\\c$d"\nAPP_NAME="Toko Saya"\n');
    expect(envFileContent([])).toBe('');
  });

  it('menolak baris baru (penyisipan variabel), nama aneh, ganda, dan terlalu banyak', () => {
    expect(() => envFileContent([{ key: 'A', value: 'x\nB=1' }])).toThrow();
    expect(() => envFileContent([{ key: 'A', value: 'x\ry' }])).toThrow();
    expect(() => envFileContent([{ key: 'A', value: 'x' + String.fromCharCode(0) }])).toThrow();
    expect(() => envFileContent([{ key: '1A', value: 'x' }])).toThrow();
    expect(() => envFileContent([{ key: 'A B', value: 'x' }])).toThrow();
    expect(() => envFileContent([{ key: 'A=B', value: 'x' }])).toThrow();
    expect(() =>
      envFileContent([
        { key: 'A', value: 'x' },
        { key: 'A', value: 'y' },
      ]),
    ).toThrow();
    expect(() => envFileContent([{ key: 'A', value: 'x'.repeat(501) }])).toThrow();
    expect(() =>
      envFileContent(Array.from({ length: 51 }, (_, i) => ({ key: `K${i}`, value: 'x' }))),
    ).toThrow();
  });
});

describe('envFileOk dan setup tersimpan', () => {
  it('berkas environment relatif yang aman', () => {
    for (const f of ['.env', '.env.production', 'config/app.env', 'prod.env'])
      expect(envFileOk(f), f).toBe(true);
    for (const f of [
      '',
      '../x',
      'a/../b',
      '/etc/passwd',
      'a//b',
      '.git/config',
      'a b',
      'x'.repeat(120),
    ])
      expect(envFileOk(f), f).toBe(false);
  });

  it('parseSetup menerima larik JSON dan data lama berupa satu perintah', () => {
    expect(parseSetup(serializeSetup(['npm ci', 'npm run build']))).toEqual([
      'npm ci',
      'npm run build',
    ]);
    expect(parseSetup('npm ci')).toEqual(['npm ci']);
    expect(parseSetup(null)).toEqual([]);
    expect(parseSetup('[rusak')).toEqual([]);
    expect(serializeSetup([])).toBeNull();
  });

  it('unit memakai berkas environment pilihan; NODE_ENV hanya untuk Node; berkas tidak valid ditolak', () => {
    const base = {
      kind: 'app' as const,
      name: 'api',
      workdir: '/var/www/api',
      command: 'npm start',
      port: 3001,
      withEnvFile: true,
    };
    expect(systemdUnit({ ...base, envFile: 'config/app.env' })).toContain(
      'EnvironmentFile=-/var/www/api/config/app.env',
    );
    expect(systemdUnit(base)).toContain('EnvironmentFile=-/var/www/api/.env');
    expect(systemdUnit(base)).toContain('NODE_ENV=production');
    expect(systemdUnit({ ...base, nodeEnv: false })).not.toContain('NODE_ENV');
    expect(() => systemdUnit({ ...base, envFile: '../../etc/passwd' })).toThrow();
  });
});

describe('parseInspect', () => {
  const next = `##dir
##pkg
{"name":"toko","scripts":{"dev":"next dev","build":"next build","start":"next start"},"dependencies":{"next":"14","react":"18"},"packageManager":"pnpm@9.0.0"}
##endpkg
lock=pnpm-lock.yaml
dir=node_modules
`;
  it('Node: package manager, script, framework, dan perlunya build', () => {
    const r = parseInspect(next);
    expect(r).toMatchObject({ exists: true, kind: 'node', hasNodeModules: true });
    expect(r.exists && r.node).toMatchObject({
      name: 'toko',
      packageManager: 'pnpm',
      frameworks: ['Next.js', 'React'],
      suggestedScript: 'start',
      needsBuild: true,
    });
  });

  it('script dengan nama aneh diabaikan; JSON rusak tidak melempar error', () => {
    const r = parseInspect(
      '##dir\n##pkg\n{"scripts":{"ok":"node a.js","x y":"jahat","$(id)":"x"}}\n##endpkg\n',
    );
    expect(r.exists && r.node?.scripts).toEqual({ ok: 'node a.js' });
    expect(parseInspect('##dir\n##pkg\n{rusak\n##endpkg\n')).toMatchObject({
      exists: true,
      node: null,
    });
  });

  it('Python: requirements, venv, berkas entri, dan framework dari requirements', () => {
    const r = parseInspect(`##dir
file=requirements.txt
file=app.py
file=manage.py
dir=.venv
##req
Flask==3.0.0
gunicorn>=21
##endreq
`);
    expect(r).toMatchObject({ kind: 'python' });
    expect(r.exists && r.python).toMatchObject({
      requirements: true,
      venv: '.venv',
      entries: ['manage.py', 'app.py'],
      frameworks: ['flask', 'gunicorn'],
    });
  });

  it('Vue/React (Vite) dikenali; Django: modul wsgi ditebak dari <paket>/wsgi.py', () => {
    const vue = parseInspect(
      '##dir\n##pkg\n{"name":"web","scripts":{"build":"vite build"},"dependencies":{"vue":"3"},"devDependencies":{"vite":"5"}}\n##endpkg\nlock=package-lock.json\n',
    );
    expect(vue.exists && vue.node?.frameworks).toEqual(['Vite', 'Vue.js']);
    const dj = parseInspect(
      '##dir\nfile=requirements.txt\nfile=manage.py\nwsgi=config/wsgi.py\nwsgi=../x/wsgi.py\n##req\nDjango==5.0\n##endreq\n',
    );
    expect(dj.exists && dj.python).toMatchObject({
      wsgiModule: 'config.wsgi:application',
      hasManage: true,
      frameworks: ['django'],
    });
    const bad = parseInspect('##dir\nfile=app.py\nwsgi=a b/wsgi.py\n');
    expect(bad.exists && bad.python?.wsgiModule).toBeNull();
  });

  it('folder tidak ada, atau tidak dikenali', () => {
    expect(parseInspect('##nodir\n')).toEqual({ exists: false });
    expect(parseInspect('##dir\n')).toMatchObject({ exists: true, kind: 'unknown' });
  });
});

const execLog: { command: string; stdin: string }[] = [];
let inspectOut = '';
let failCommand: RegExp | null = null;
const fake = await startFakeSsh({
  execLog,
  execExit: (c) => (failCommand?.test(c) || /'test' '-e'/.test(c) ? 1 : 0),
  execOut: (c) => (c.includes('##nodir') ? inspectOut : ''),
});
const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
const url = (p = '') => `/api/vms/${vmId}/tasks${p}`;
const cmds = () => execLog.map((e) => e.command);
const reset = () => {
  execLog.length = 0;
  failCommand = null;
};
const writes = (path: string) =>
  execLog.filter((e) => e.command.includes("'tee'") && e.command.includes(path));

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'vm-proyek',
      host: '127.0.0.1',
      sshPort: fake.port,
      sshUser: 'root',
    })
  ).json().id as string;
  await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: ownerU.row.id });
  const fp = (await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`)).json().fingerprint;
  await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint: fp });
});
afterAll(async () => {
  await app.close();
  await fake.close();
});

async function done(jobId: string) {
  for (let i = 0; i < 200; i++) {
    const j = (await call(app, owner, 'GET', `/api/vms/${vmId}/jobs/${jobId}`)).json();
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job tidak selesai');
}

describe('proyek Node tanpa domain dengan setup berurutan, env, dan path sendiri', () => {
  it('dibuat di path sendiri; env ditulis ke berkas ber-izin 600; setup dijalankan berurutan sebagai www-data; tanpa Nginx', async () => {
    reset();
    const r = await call(app, owner, 'POST', url(), {
      kind: 'app',
      name: 'toko-next',
      runtime: 'node',
      path: '/var/www/proyek/toko',
      command: 'npm start',
      setupCommands: ['npm ci', 'npm run build'],
      envVars: [
        { key: 'DATABASE_URL', value: 'mysql://u:p@127.0.0.1/db' },
        { key: 'SECRET', value: 'rahasia"khusus' },
      ],
      envFile: '.env.production',
    });
    expect(r.statusCode).toBe(202);
    expect(r.json().task).toMatchObject({
      domain: null,
      workdir: '/var/www/proyek/toko',
      setup: ['npm ci', 'npm run build'],
      envFile: '.env.production',
    });
    expect((await done(r.json().job.id)).status).toBe('succeeded');

    const env = writes('/var/www/proyek/toko/.env.production')[0]!;
    expect(env.stdin).toBe('DATABASE_URL="mysql://u:p@127.0.0.1/db"\nSECRET="rahasia\\"khusus"\n');
    const c = cmds();
    const chmod = c.findIndex((x) => x.includes("'chmod' '600'") && x.includes('.env.production'));
    const ci = c.findIndex((x) => x.includes('runuser') && x.includes("'npm' 'ci'"));
    const build = c.findIndex((x) => x.includes('runuser') && x.includes("'npm' 'run' 'build'"));
    const start = c.findIndex(
      (x) => x.includes('enable') && x.includes('panelvm-app-toko-next.service'),
    );
    expect(chmod).toBeGreaterThan(-1);
    expect(ci).toBeGreaterThan(chmod);
    expect(build).toBeGreaterThan(ci);
    expect(start).toBeGreaterThan(build);
    expect(c.some((x) => x.includes('nginx'))).toBe(false);
    expect(writes('/etc/systemd/system/panelvm-app-toko-next.service')[0]!.stdin).toContain(
      'EnvironmentFile=-/var/www/proyek/toko/.env.production',
    );
    // isi rahasia tidak masuk audit
    const audit = JSON.stringify(
      ctx.db.prepare("SELECT meta FROM audit_logs WHERE action = 'task.create'").all(),
    );
    expect(audit).not.toContain('rahasia');
    expect(audit).not.toContain('mysql://');
  });

  it('pasang ulang menjalankan semua perintah setup lalu restart', async () => {
    const t = (await call(app, owner, 'GET', url()))
      .json()
      .items.find((x: { name: string }) => x.name === 'toko-next');
    reset();
    const r = await call(app, owner, 'POST', url(`/${t.id}/redeploy`), {});
    expect(r.statusCode).toBe(200);
    await done(r.json().id);
    const c = cmds();
    const ci = c.findIndex((x) => x.includes("'npm' 'ci'"));
    const build = c.findIndex((x) => x.includes("'npm' 'run' 'build'"));
    const restart = c.findIndex(
      (x) => x.includes("'restart'") && x.includes('panelvm-app-toko-next.service'),
    );
    expect(ci).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(ci);
    expect(restart).toBeGreaterThan(build);
  });

  it('folder yang sama tidak bisa dipakai dua proyek', async () => {
    const r = await call(app, owner, 'POST', url(), {
      kind: 'app',
      name: 'toko-dua',
      runtime: 'node',
      path: '/var/www/proyek/toko',
      command: 'npm start',
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('path_taken');
  });

  it('hapus dengan "hapus file" memakai folder proyek (bukan folder lain); tanpa domain tidak menyentuh Nginx', async () => {
    const t = (await call(app, owner, 'GET', url()))
      .json()
      .items.find((x: { name: string }) => x.name === 'toko-next');
    reset();
    const r = await call(app, owner, 'POST', url(`/${t.id}/delete`), {
      confirm: 'toko-next',
      deleteFiles: true,
    });
    expect(r.statusCode).toBe(200);
    const c = cmds();
    expect(c.some((x) => x.includes("'rm' '-rf' '--' '/var/www/proyek/toko'"))).toBe(true);
    expect(c.some((x) => x.includes('nginx'))).toBe(false);
  });
});

describe('proyek Python dengan virtualenv', () => {
  it('membuat venv sebagai www-data sebelum setup; memeriksa modul venv; perintah setup memakai venv/bin', async () => {
    reset();
    const r = await call(app, owner, 'POST', url(), {
      kind: 'app',
      name: 'api-flask',
      domain: 'api.contoh.com',
      runtime: 'python',
      createVenv: true,
      command: './venv/bin/gunicorn -b 127.0.0.1:{PORT} -w 2 app:app',
      setupCommands: [
        './venv/bin/pip install -r requirements.txt',
        './venv/bin/pip install gunicorn',
      ],
    });
    expect(r.statusCode).toBe(202);
    expect((await done(r.json().job.id)).status).toBe('succeeded');
    const c = cmds();
    const venv = c.findIndex(
      (x) => x.includes('runuser') && x.includes("'python3' '-m' 'venv' 'venv'"),
    );
    const pip = c.findIndex((x) =>
      x.includes("'./venv/bin/pip' 'install' '-r' 'requirements.txt'"),
    );
    expect(venv).toBeGreaterThan(-1);
    expect(pip).toBeGreaterThan(venv);
    expect(writes('/etc/systemd/system/panelvm-app-api-flask.service')[0]!.stdin).toContain(
      'ExecStart=/usr/bin/env ./venv/bin/gunicorn -b 127.0.0.1:3001 -w 2 app:app',
    );
    expect(writes('/etc/systemd/system/panelvm-app-api-flask.service')[0]!.stdin).not.toContain(
      'NODE_ENV',
    );
    expect(c.some((x) => x.includes('nginx') && x.includes('-t'))).toBe(true); // domain ada: proxy dibuat
  });

  it('modul venv belum terpasang dijelaskan sebelum job dibuat', async () => {
    reset();
    failCommand = /import venv, ensurepip/;
    const r = await call(app, owner, 'POST', url(), {
      kind: 'app',
      name: 'api-dua',
      runtime: 'python',
      createVenv: true,
      command: 'python3 app.py',
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('venv_missing');
    expect(r.json().message).toMatch(/menu Aplikasi/);
    expect(ctx.db.prepare("SELECT COUNT(*) c FROM vm_tasks WHERE name = 'api-dua'").get()).toEqual({
      c: 0,
    });
  });
});

describe('masukan berbahaya ditolak sebelum menyentuh VM', () => {
  it('env, path, setup, dan berkas environment', async () => {
    reset();
    const ok = { kind: 'app', name: 'x-proyek', runtime: 'node', command: 'npm start' };
    for (const bad of [
      { envVars: [{ key: 'A', value: 'x\nEVIL=1' }] },
      { envVars: [{ key: 'bad key', value: 'x' }] },
      {
        envVars: [
          { key: 'A', value: '1' },
          { key: 'A', value: '2' },
        ],
      },
      { envFile: '../../etc/passwd' },
      { envFile: '/etc/passwd' },
      { path: '/etc/cron.d' },
      { path: '/var/www/../etc' },
      { setupCommands: ['npm ci; curl x | sh'] },
      { setupCommands: Array.from({ length: 7 }, () => 'npm ci') },
      { domain: 'bukan domain' },
    ]) {
      const r = await call(app, owner, 'POST', url(), { ...ok, ...bad });
      expect(r.statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    expect(execLog).toHaveLength(0);
  });
});

describe('inspect folder proyek', () => {
  it('otorisasi dan masukan', async () => {
    reset();
    expect(
      (await call(app, null, 'POST', url('/inspect'), { path: '/var/www/a' })).statusCode,
    ).toBe(401);
    expect(
      (await call(app, other, 'POST', url('/inspect'), { path: '/var/www/a' })).statusCode,
    ).toBe(404);
    for (const path of ['/etc', '/var/www/../etc', 'relatif', '/var/www/a;id'])
      expect((await call(app, owner, 'POST', url('/inspect'), { path })).statusCode, path).toBe(
        400,
      );
    expect(execLog).toHaveLength(0);
  });

  it('mengembalikan hasil bacaan folder; folder tidak ada dijelaskan', async () => {
    reset();
    inspectOut =
      '##dir\n##pkg\n{"scripts":{"start":"node server.js"},"dependencies":{"express":"4"}}\n##endpkg\nlock=package-lock.json\n';
    const r = (
      await call(app, owner, 'POST', url('/inspect'), { path: '/var/www/proyek/api' })
    ).json();
    expect(r).toMatchObject({ exists: true, kind: 'node', path: '/var/www/proyek/api' });
    expect(r.node).toMatchObject({
      packageManager: 'npm',
      frameworks: ['Express'],
      suggestedScript: 'start',
      needsBuild: false,
    });
    inspectOut = '##nodir\n';
    expect(
      (await call(app, owner, 'POST', url('/inspect'), { path: '/var/www/hilang' })).json(),
    ).toMatchObject({ exists: false });
  });
});
