import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPlan } from '../src/modules/software/install.js';
import { parseOsRelease } from '../src/modules/software/status.js';
import { cleanLog, extractToken, UNIT_CONTENT } from '../src/modules/cloudflared/routes.js';
import { apacheConf } from '../src/modules/sites/apache.js';
import { nginxConf } from '../src/modules/sites/nginx.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

const TOKEN = `eyJhIjoi${'A1b2C3d4'.repeat(12)}In0=`;

describe('token dan unit', () => {
  it('token diambil dari token polos maupun dari perintah lengkap Cloudflare', () => {
    expect(extractToken(TOKEN)).toBe(TOKEN);
    expect(extractToken(`  sudo cloudflared service install ${TOKEN}\n`)).toBe(TOKEN);
    for (const bad of ['', 'abc', 'eyJ pendek', `${TOKEN};id`, `x ${TOKEN.slice(3)}`, '$(id)']) {
      expect(extractToken(bad), bad).toBeNull();
    }
  });

  it('unit systemd tidak memuat token dan membaca dari EnvironmentFile', () => {
    expect(UNIT_CONTENT).toContain('EnvironmentFile=/etc/cloudflared/panel.env');
    expect(UNIT_CONTENT).not.toContain('--token');
    expect(UNIT_CONTENT).not.toContain('eyJ');
  });

  it('log disaring: token yang sempat tercetak disembunyikan', () => {
    expect(cleanLog(`gagal pakai ${TOKEN} di sini`)).not.toContain(TOKEN);
  });

  it('IP pengunjung asli dibaca dari X-Forwarded-For juga untuk lalu lintas dari cloudflared (127.0.0.1)', () => {
    expect(nginxConf('a.contoh.com', 'static', null)).toContain('set_real_ip_from 127.0.0.0/8;');
    expect(apacheConf('a.contoh.com', 'static', null)).toContain(
      'RemoteIPInternalProxy 127.0.0.0/8',
    );
    expect(apacheConf('a.contoh.com', 'static', null)).toContain('RemoteIPHeader X-Forwarded-For');
  });
});

describe('rencana pemasangan cloudflared', () => {
  it('memakai repositori resmi dengan kunci, daftar, update, lalu pasang', () => {
    const p = buildPlan(
      { item: 'cloudflared' },
      parseOsRelease('ID=debian\nVERSION_CODENAME=bookworm\nPRETTY_NAME=x'),
      { phpVersions: [], pgVersions: [] },
    );
    const text = p.steps.map((s) => s.argv.join(' '));
    expect(text.some((t) => t.includes('https://pkg.cloudflare.com/cloudflare-main.gpg'))).toBe(
      true,
    );
    expect(p.steps.some((s) => s.stdin?.includes('pkg.cloudflare.com/cloudflared any main'))).toBe(
      true,
    );
    expect(p.steps.at(-1)!.argv.join(' ')).toContain('cloudflared');
    expect(p.verifyPackages).toEqual(['cloudflared']);
  });
});

const execLog: { command: string; stdin: string }[] = [];
let installed = true;
let configured = true;
let active = 'active';
const fake = await startFakeSsh({
  execLog,
  execExit: (c) => {
    if (/'cloudflared' '--version'/.test(c)) return installed ? 0 : 127;
    if (/'test' '-f'/.test(c)) return configured ? 0 : 1;
    return 0;
  },
  execOut: (c) =>
    /'cloudflared' '--version'/.test(c)
      ? 'cloudflared version 2025.6.1 (built 2025-06-01)'
      : /is-active/.test(c)
        ? active
        : /journalctl/.test(c)
          ? `Registered tunnel connection ${TOKEN}`
          : '',
});
const built = await makeApp();
const { app, ctx: appCtx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
const url = (p = '') => `/api/vms/${vmId}/cloudflared${p}`;

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'VM Budi 1',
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

describe('API Cloudflare Tunnel', () => {
  it('otorisasi: tanpa login 401, client lain 404, tanpa perintah ke VM', async () => {
    execLog.length = 0;
    for (const [m, p] of [
      ['GET', ''],
      ['POST', '/connect'],
      ['POST', '/disconnect'],
    ] as const) {
      const body = m === 'POST' ? { token: TOKEN } : undefined;
      expect((await call(app, null, m, url(p), body)).statusCode, p).toBe(401);
      expect((await call(app, other, m, url(p), body)).statusCode, p).toBe(404);
    }
    expect(execLog).toHaveLength(0);
  });

  it('status: belum terpasang, belum dikonfigurasi, berjalan dan gagal', async () => {
    installed = false;
    expect((await call(app, owner, 'GET', url())).json()).toMatchObject({
      installed: false,
      state: 'not_installed',
    });
    installed = true;
    configured = false;
    expect((await call(app, owner, 'GET', url())).json()).toMatchObject({
      installed: true,
      version: expect.stringContaining('2025.6.1'),
      state: 'not_configured',
    });
    configured = true;
    const r = (await call(app, owner, 'GET', url())).json();
    expect(r.state).toBe('running');
    expect(JSON.stringify(r)).not.toContain(TOKEN); // token di log disaring
    active = 'failed';
    expect((await call(app, owner, 'GET', url())).json().state).toBe('failing');
    active = 'active';
  });

  it('connect: token hanya lewat stdin ke berkas 600, tidak di argumen, audit, atau respons', async () => {
    execLog.length = 0;
    const r = await call(app, owner, 'POST', url('/connect'), {
      token: `sudo cloudflared service install ${TOKEN}`,
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().state).toBe('running');
    expect(JSON.stringify(r.json())).not.toContain(TOKEN);
    expect(execLog.some((e) => e.command.includes(TOKEN))).toBe(false);
    const envWrite = execLog.find((e) => e.command.includes('umask 077'))!;
    expect(envWrite.stdin).toBe(`TUNNEL_TOKEN=${TOKEN}\n`);
    expect(execLog.some((e) => e.stdin.includes('[Service]'))).toBe(true);
    expect(execLog.some((e) => e.command.includes("'enable' 'cloudflared-panel'"))).toBe(true);
    const audit = JSON.stringify(
      appCtx.db.prepare("SELECT * FROM audit_logs WHERE action LIKE 'cloudflared.%'").all(),
    );
    expect(audit).toContain('cloudflared.connect');
    expect(audit).not.toContain(TOKEN);
  });

  it('connect: token salah ditolak dengan petunjuk; belum terpasang dijelaskan', async () => {
    execLog.length = 0;
    for (const bad of ['pendek', `${TOKEN};reboot`, 'x'.repeat(100)]) {
      const r = await call(app, owner, 'POST', url('/connect'), { token: bad });
      expect(r.statusCode, bad).toBe(400);
    }
    expect(execLog).toHaveLength(0);
    installed = false;
    const r = await call(app, owner, 'POST', url('/connect'), { token: TOKEN });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('cloudflared_missing');
    installed = true;
  });

  it('disconnect menghentikan layanan dan menghapus token', async () => {
    execLog.length = 0;
    expect((await call(app, owner, 'POST', url('/disconnect'), {})).statusCode).toBe(200);
    const c = execLog.map((e) => e.command);
    expect(c.some((x) => x.includes("'disable' '--now' 'cloudflared-panel'"))).toBe(true);
    expect(c.some((x) => x.includes('/etc/cloudflared/panel.env'))).toBe(true);
  });
});
