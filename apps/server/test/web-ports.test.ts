import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apacheConf } from '../src/modules/sites/apache.js';
import { nginxConf } from '../src/modules/sites/nginx.js';
import { nextPublicPort, parseListening, portProblem } from '../src/modules/sites/ports.js';
import { proxyConf } from '../src/modules/tasks/spec.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

describe('aturan port', () => {
  it('menolak port sistem, layanan, rentang aplikasi, SSH, dan yang diblokir browser', () => {
    for (const p of [0, 22, 80, 443, 1023, 65536, 8001.5, 2222, 3001, 3306, 5432, 6000, 10080])
      expect(portProblem(p, 2222), String(p)).not.toBeNull();
    for (const p of [1024, 5173, 8001, 8080, 65535])
      expect(portProblem(p, 22), String(p)).toBeNull();
  });

  it('membaca port dari keluaran ss dan memilih port bebas pertama', () => {
    const out = [
      'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*',
      'LISTEN 0 511    [::]:8001    [::]:*',
      'LISTEN 0 128 127.0.0.1:3306 0.0.0.0:*',
      'LISTEN 0 4096      *:8002       *:*',
      '',
      'baris aneh',
    ].join('\n');
    expect(parseListening(out).sort((a, b) => a - b)).toEqual([80, 3306, 8001, 8002]);
    expect(nextPublicPort(new Set([8001, 8002]), 22)).toBe(8003);
    expect(nextPublicPort(new Set(), 8001)).toBe(8002);
    expect(nextPublicPort(new Set(Array.from({ length: 999 }, (_, i) => 8001 + i)), 22)).toBeNull();
  });
});

describe('konfigurasi web server dengan port tambahan', () => {
  it('Nginx: port 80 tetap ada, port tambahan dan pengalihan relatif ditambahkan', () => {
    const c = nginxConf('a.contoh.com', 'laravel', '8.3', null, false, 8001);
    expect(c).toContain('    listen 80;\n    listen 8001;\n    absolute_redirect off;\n');
    expect(nginxConf('a.contoh.com', 'static', null)).not.toContain('absolute_redirect');
    expect(() => nginxConf('a.contoh.com', 'static', null, null, false, 22)).toThrow(/Port/);
  });

  it('Apache: Listen dan VirtualHost untuk port tambahan', () => {
    const c = apacheConf('a.contoh.com', 'php', '8.3', null, 8001);
    expect(c.startsWith('Listen 8001\n<VirtualHost *:80 *:8001>\n')).toBe(true);
    expect(apacheConf('a.contoh.com', 'php', '8.3')).not.toContain('Listen ');
  });

  it('proxy aplikasi: domain saja sama seperti dulu; tanpa domain wajib punya port', () => {
    const plain = proxyConf('a.contoh.com', 3001);
    expect(plain).toContain('    listen 80;\n    server_name a.contoh.com;');
    expect(plain).toContain('proxy_set_header Host $host;');
    const both = proxyConf('a.contoh.com', 3001, 8001);
    expect(both).toContain('    listen 80;\n    listen 8001;\n');
    expect(() => proxyConf(null, 3001)).toThrow(/wajib/);
  });
});

const execLog: { command: string; stdin: string }[] = [];
let failCommand: RegExp | null = null;
let listening = '';
let ufw = false;
const fake = await startFakeSsh({
  execLog,
  execExit: (c) => (failCommand?.test(c) ? 1 : 0),
  execOut: (c) => {
    if (c.includes("'ss' '-ltnH'")) return listening;
    if (ufw && c.includes('ufw allow')) return '[peringatan] Firewall ufw aktif.\n';
    return '';
  },
});
const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
const ids: Record<string, string> = {};

const insertSite = (domain: string, server: 'nginx' | 'apache' = 'nginx') => {
  const id = crypto.randomUUID();
  ctx.db
    .prepare(
      'INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, web_server, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(id, vmId, domain, 'php', '8.3', `/var/www/${domain}`, server, Date.now());
  ids[domain] = id;
};
const url = (domain: string, action = 'port') => `/api/vms/${vmId}/sites/${ids[domain]}/${action}`;
const portOf = (domain: string) =>
  (
    ctx.db.prepare('SELECT listen_port AS p FROM sites WHERE id = ?').get(ids[domain]) as {
      p: number | null;
    }
  ).p;
const written = (domain: string) =>
  execLog.filter((e) => e.command.includes("'tee'") && e.command.includes(`/${domain}.conf`));
const reset = () => {
  execLog.length = 0;
  failCommand = null;
  listening = '';
  ufw = false;
};

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  const r = await call(app, admin, 'POST', '/api/vms', {
    name: 'vm-port',
    host: '127.0.0.1',
    sshPort: fake.port,
    sshUser: 'root',
  });
  vmId = r.json().id as string;
  await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: ownerU.row.id });
  const fp = (await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`)).json().fingerprint;
  await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint: fp });
  insertSite('satu.contoh.com');
  insertSite('dua.contoh.com');
  insertSite('apache.contoh.com', 'apache');
});
afterAll(async () => {
  await app.close();
  await fake.close();
});

describe('POST /sites/:id/port', () => {
  it('otorisasi: tanpa login 401, client lain 404, tidak ada yang dijalankan di VM', async () => {
    reset();
    expect((await call(app, null, 'POST', url('satu.contoh.com'), { port: 8001 })).statusCode).toBe(
      401,
    );
    expect(
      (await call(app, other, 'POST', url('satu.contoh.com'), { port: 8001 })).statusCode,
    ).toBe(404);
    expect(execLog).toHaveLength(0);
  });

  it('otomatis memilih port bebas, memperingatkan bila ufw aktif, dan tercatat di audit', async () => {
    reset();
    listening = 'LISTEN 0 511 0.0.0.0:8001 0.0.0.0:*\n';
    ufw = true;
    const r = await call(app, owner, 'POST', url('satu.contoh.com'), { port: 'auto' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().site.port).toBe(8002);
    expect(r.json().firewall).toMatch(/ufw/);
    expect(written('satu.contoh.com').at(-1)!.stdin).toContain('listen 8002;');
    const last = ctx.db
      .prepare('SELECT action, meta FROM audit_logs ORDER BY id DESC LIMIT 1')
      .get() as { action: string; meta: string };
    expect(last.action).toBe('site.port');
    expect(JSON.parse(last.meta)).toMatchObject({ from: null, to: 8002 });
    const list = (await call(app, owner, 'GET', `/api/vms/${vmId}/sites`)).json().items as {
      domain: string;
      port: number | null;
    }[];
    expect(list.find((s) => s.domain === 'satu.contoh.com')!.port).toBe(8002);
  });

  it('port milik web lain atau sedang dipakai ditolak; port sendiri boleh tetap', async () => {
    reset();
    for (const [port, status] of [
      [8002, 409],
      [22, 400],
      [3306, 400],
      [8.5, 400],
    ] as const)
      expect(
        (await call(app, owner, 'POST', url('dua.contoh.com'), { port })).statusCode,
        String(port),
      ).toBe(status);
    listening = 'LISTEN 0 511 0.0.0.0:9000 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:9100 0.0.0.0:*\n';
    const busy = await call(app, owner, 'POST', url('dua.contoh.com'), { port: 9100 });
    expect(busy.statusCode).toBe(409);
    expect(written('dua.contoh.com')).toHaveLength(0);
    reset();
    const same = await call(app, owner, 'POST', url('satu.contoh.com'), { port: 8002 });
    expect(same.statusCode).toBe(200);
    expect(execLog).toHaveLength(0);
  });

  it('konfigurasi ditolak web server: dikembalikan, port tidak disimpan', async () => {
    reset();
    failCommand = /'nginx' '-t'/;
    const r = await call(app, owner, 'POST', url('dua.contoh.com'), { port: 9200 });
    expect(r.statusCode).toBe(422);
    expect(portOf('dua.contoh.com')).toBeNull();
    expect(written('dua.contoh.com').at(-1)!.stdin).not.toContain('9200');
  });

  it('penulisan ulang konfigurasi lain (versi PHP, situs utama) tetap membawa port', async () => {
    reset();
    await call(app, owner, 'POST', url('satu.contoh.com', 'php'), { phpVersion: '8.2' });
    expect(written('satu.contoh.com').at(-1)!.stdin).toContain('listen 8002;');
    reset();
    await call(app, owner, 'POST', url('satu.contoh.com', 'default'), { enabled: true });
    expect(written('satu.contoh.com').at(-1)!.stdin).toContain(
      'listen 80 default_server;\n    listen 8002;',
    );
  });

  it('Apache memakai Listen, dan null menghapus port', async () => {
    reset();
    const on = await call(app, owner, 'POST', url('apache.contoh.com'), { port: 9300 });
    expect(on.statusCode, on.body).toBe(200);
    expect(written('apache.contoh.com').at(-1)!.stdin).toContain('Listen 9300\n');
    reset();
    const off = await call(app, owner, 'POST', url('apache.contoh.com'), { port: null });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().site.port).toBeNull();
    expect(written('apache.contoh.com').at(-1)!.stdin).not.toContain('Listen ');
  });
});
