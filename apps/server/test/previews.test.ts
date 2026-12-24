import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, ORIGIN, seedUser, type Client, type TestUser } from './helpers.js';

const BASE = 'preview.test';
const built = await makeApp(false, { PREVIEW_BASE_DOMAIN: BASE });
const { app, ctx } = built;

let fake: Awaited<ReturnType<typeof startFakeSsh>>;
let appServer: http.Server;
let appPort = 0;
let panelPort = 0;
let admin: Client, a: Client, b: Client;
let userA: TestUser, userB: TestUser;
let vmA = '';
let vmB = '';
let closedPort = 0;

interface PreviewDto {
  id: string;
  url: string;
  port: number;
  label: string;
  expiresAt: number;
}
const hostOf = (url: string) => new URL(url).host;

/** Request mentah ke panel dengan header Host tertentu (meniru Cloudflare/NPM meneruskan host asli). */
function raw(
  host: string,
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port: panelPort,
          path,
          method: init.method ?? 'GET',
          headers: { host, ...init.headers },
        },
        (res) => {
          let body = '';
          res.on('data', (d: Buffer) => (body += d.toString('utf8')));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      r.on('error', reject);
      r.end(init.body);
    },
  );
}

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function createPreview(c: Client, vmId: string, body: Record<string, unknown>) {
  return call(app, c, 'POST', `/api/vms/${vmId}/previews`, body);
}

/** Atur "Batas situs" akun langsung di DB (jalur admin lewat PATCH /api/users diuji di test batas preview). */
const setMaxSites = (userId: string, n: number) =>
  ctx.db.prepare('UPDATE users SET max_sites = ? WHERE id = ?').run(n, userId);

async function approveHostKey(vmId: string) {
  const scan = await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`);
  const fingerprint = scan.json().fingerprint as string;
  const ok = await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint });
  expect(ok.statusCode).toBe(200);
}

beforeAll(async () => {
  fake = await startFakeSsh();

  // "Aplikasi teman" di dalam VM: membalas info request dan meng-echo WebSocket.
  appServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString('utf8')));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-app', 'yes');
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          xff: req.headers['x-forwarded-for'],
          xfProto: req.headers['x-forwarded-proto'],
          xfHost: req.headers['x-forwarded-host'],
          origin: req.headers.origin ?? null,
          cookie: req.headers.cookie ?? null,
          body,
        }),
      );
    });
  });
  const wss = new WebSocketServer({ server: appServer });
  wss.on('connection', (ws) => ws.on('message', (m) => ws.send(`echo:${m.toString()}`)));
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r));
  appPort = (appServer.address() as AddressInfo).port;
  closedPort = await freePort();

  await app.listen({ port: 0, host: '127.0.0.1' });
  panelPort = (app.server.address() as AddressInfo).port;

  const adminU = await seedUser(built, 'admin@contoh.com', 'admin');
  userA = await seedUser(built, 'a@contoh.com');
  userB = await seedUser(built, 'b@contoh.com');
  admin = await login(app, adminU);
  a = await login(app, userA);
  b = await login(app, userB);

  const mk = async (name: string) => {
    const r = await call(app, admin, 'POST', '/api/vms', {
      name,
      host: '127.0.0.1',
      sshPort: fake.port,
      sshUser: 'tester',
    });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  };
  vmA = await mk('vm-a');
  vmB = await mk('vm-b');
  await call(app, admin, 'PUT', `/api/vms/${vmA}/assignment`, { userId: userA.row.id });
  await call(app, admin, 'PUT', `/api/vms/${vmB}/assignment`, { userId: userB.row.id });
  await approveHostKey(vmA);
  await approveHostKey(vmB);
});

afterAll(async () => {
  await app.close();
  await fake.close();
  await new Promise<void>((r) => appServer.close(() => r()));
});

describe('pembuatan dan otorisasi', () => {
  let pa: PreviewDto;

  it('client pemilik VM membuat preview; alamat acak di bawah domain dasar', async () => {
    const res = await createPreview(a, vmA, { port: appPort, label: 'Tugas Web', ttlHours: 2 });
    expect(res.statusCode).toBe(201);
    pa = res.json() as PreviewDto;
    expect(pa.url).toMatch(new RegExp(`^https://pv-[a-z2-7]{26}\\.${BASE.replace('.', '\\.')}$`));
    expect(pa.port).toBe(appPort);
    expect(pa.expiresAt).toBeGreaterThan(Date.now() + 1.9 * 3_600_000);
    expect(pa.expiresAt).toBeLessThan(Date.now() + 2.1 * 3_600_000);
  });

  it('dua preview tidak pernah memakai alamat yang sama', async () => {
    const r2 = await createPreview(a, vmA, { port: closedPort });
    expect(r2.statusCode).toBe(201);
    expect((r2.json() as PreviewDto).url).not.toBe(pa.url);
    await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${(r2.json() as PreviewDto).id}`);
  });

  it('client lain tidak bisa melihat, membuat, memperpanjang, mengecek, atau mencabut (404)', async () => {
    expect((await call(app, b, 'GET', `/api/vms/${vmA}/previews`)).statusCode).toBe(404);
    expect((await createPreview(b, vmA, { port: 4000 })).statusCode).toBe(404);
    expect(
      (await call(app, b, 'POST', `/api/vms/${vmA}/previews/${pa.id}/extend`, { ttlHours: 5 }))
        .statusCode,
    ).toBe(404);
    expect((await call(app, b, 'POST', `/api/vms/${vmA}/previews/${pa.id}/check`)).statusCode).toBe(
      404,
    );
    expect((await call(app, b, 'DELETE', `/api/vms/${vmA}/previews/${pa.id}`)).statusCode).toBe(
      404,
    );
  });

  it('id preview milik VM lain tidak bisa dipakai lewat VM sendiri (lintas VM)', async () => {
    expect((await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${pa.id}`)).statusCode).toBe(
      404,
    );
    expect(
      (await call(app, b, 'POST', `/api/vms/${vmB}/previews/${pa.id}/extend`, { ttlHours: 5 }))
        .statusCode,
    ).toBe(404);
    const still = await call(app, a, 'GET', `/api/vms/${vmA}/previews`);
    expect(still.json().items.map((p: PreviewDto) => p.id)).toContain(pa.id);
  });

  it('tanpa login ditolak (401) dan tanpa token CSRF ditolak (403)', async () => {
    expect((await call(app, null, 'GET', `/api/vms/${vmA}/previews`)).statusCode).toBe(401);
    const noCsrf = await app.inject({
      method: 'POST',
      url: `/api/vms/${vmA}/previews`,
      headers: { origin: ORIGIN, cookie: a.cookie },
      payload: { port: 4000 },
    });
    expect(noCsrf.statusCode).toBe(403);
  });

  it('admin tidak bisa membuat preview, tetapi bisa memantau dan mencabut', async () => {
    const denied = await createPreview(admin, vmA, { port: 4001 });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/pemilik VM/);

    const list = await call(app, admin, 'GET', '/api/admin/previews');
    expect(list.statusCode).toBe(200);
    const item = list.json().items.find((p: { id: string }) => p.id === pa.id);
    expect(item.owner).toBe('a@contoh.com');
    expect(item.vmName).toBe('vm-a');
    expect(typeof item.live).toBe('boolean');
  });

  it('client tidak bisa memakai endpoint admin', async () => {
    expect((await call(app, a, 'GET', '/api/admin/previews')).statusCode).toBe(403);
    expect((await call(app, a, 'DELETE', `/api/admin/previews/${pa.id}`)).statusCode).toBe(403);
  });

  it('modul previews dimatikan -> 403', async () => {
    const before = ctx.db.prepare('SELECT modules_enabled m FROM vms WHERE id = ?').get(vmB) as {
      m: string;
    };
    ctx.db
      .prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?')
      .run('{"previews":false}', vmB);
    expect((await createPreview(b, vmB, { port: 4000 })).statusCode).toBe(403);
    expect((await call(app, b, 'GET', `/api/vms/${vmB}/previews`)).statusCode).toBe(403);
    ctx.db.prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?').run(before.m, vmB);
  });

  it('input tidak valid ditolak dengan pesan yang jelas', async () => {
    for (const body of [
      { port: 22 },
      { port: 443 },
      { port: 1023 },
      { port: 3000, hostHeader: 'http://blog.contoh.com' },
      { port: 3000, hostHeader: 'blog.contoh.com:80' },
      { port: 70000 },
      { port: 'abc' },
      { port: 3000.5 },
      { port: 3000, ttlHours: 0 },
      { port: 3000, ttlHours: 999 },
      { port: 3000, label: '<script>alert(1)</script>' },
      { port: 3000, label: 'x'.repeat(61) },
      {},
    ]) {
      const res = await createPreview(a, vmA, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().message).toMatch(/Input tidak valid/);
    }
    const ssh = await createPreview(a, vmA, { port: fake.port });
    expect(ssh.statusCode).toBe(400);
    expect(ssh.json().error).toBe('port_reserved');
  });

  it('port yang sama dan batas jumlah per VM', async () => {
    const dup = await createPreview(a, vmA, { port: appPort });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('preview_exists');

    // Bawaan "Batas situs" akun adalah 5 dan preview mengikutinya; di sini dipatok 3 untuk menguji batas bawah.
    setMaxSites(userA.row.id, 3);
    const ids: string[] = [];
    for (const port of [closedPort, closedPort + 1]) {
      const r = await createPreview(a, vmA, { port });
      expect(r.statusCode).toBe(201);
      ids.push((r.json() as PreviewDto).id);
    }
    const over = await createPreview(a, vmA, { port: closedPort + 2 });
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe('preview_limit');
    expect(over.json().message).toMatch(/3 dari 3/);
    for (const id of ids) await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${id}`);
    setMaxSites(userA.row.id, 5);
  });

  it('batas preview per VM mengikuti "Batas situs" pemilik: naik, turun sampai minimal 3, dan maksimal 100', async () => {
    const list = async (c: Client = a) =>
      (await call(app, c, 'GET', `/api/vms/${vmA}/previews`)).json() as {
        maxPerVm: number;
        items: PreviewDto[];
      };
    const patch = (maxSites: number) =>
      call(app, admin, 'PATCH', `/api/users/${userA.row.id}`, { maxSites });
    const baseline = (await list()).items.length;

    // Bawaan akun: 5. Admin yang melihat VM itu juga mendapat angka milik pemiliknya.
    expect((await list()).maxPerVm).toBe(5);
    expect((await list(admin)).maxPerVm).toBe(5);

    // Isi sampai batas 5, lalu naikkan lewat Kelola Pengguna: preview ke-6 langsung bisa dibuat.
    const made: string[] = [];
    for (let i = 0; made.length + baseline < 5; i++) {
      const r = await createPreview(a, vmA, { port: closedPort + 10 + i });
      expect(r.statusCode).toBe(201);
      made.push((r.json() as PreviewDto).id);
    }
    const full = await createPreview(a, vmA, { port: closedPort + 40 });
    expect(full.statusCode).toBe(409);
    expect(full.json().message).toMatch(/5 dari 5/);

    expect((await patch(7)).statusCode).toBe(200);
    expect((await list()).maxPerVm).toBe(7);
    const sixth = await createPreview(a, vmA, { port: closedPort + 40 });
    expect(sixth.statusCode).toBe(201);
    made.push((sixth.json() as PreviewDto).id);

    // Diturunkan di bawah jumlah yang sudah ada: yang ada tetap hidup, tetapi tidak bisa menambah.
    expect((await patch(1)).statusCode).toBe(200);
    const floor = await list();
    expect(floor.maxPerVm).toBe(3);
    expect(floor.items.length).toBeGreaterThan(3);
    expect((await createPreview(a, vmA, { port: closedPort + 41 })).json().error).toBe(
      'preview_limit',
    );

    expect((await patch(1000)).statusCode).toBe(200);
    expect((await list()).maxPerVm).toBe(100);

    // Negatif lintas user: B tidak bisa melihat daftar preview VM milik A, tidak bisa menaikkan batas A,
    // dan batas B sendiri tidak ikut berubah.
    expect([403, 404]).toContain(
      (await call(app, b, 'GET', `/api/vms/${vmA}/previews`)).statusCode,
    );
    expect(
      (await call(app, b, 'PATCH', `/api/users/${userA.row.id}`, { maxSites: 50 })).statusCode,
    ).toBe(403);
    expect((await call(app, b, 'GET', `/api/vms/${vmB}/previews`)).json().maxPerVm).toBe(5);

    for (const id of made) await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${id}`);
    await patch(5);
  });

  it('perpanjang memajukan masa berlaku; audit tidak memuat alamat preview', async () => {
    const res = await call(app, a, 'POST', `/api/vms/${vmA}/previews/${pa.id}/extend`, {
      ttlHours: 48,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().expiresAt).toBeGreaterThan(Date.now() + 47 * 3_600_000);

    const rows = ctx.db.prepare("SELECT * FROM audit_logs WHERE action LIKE 'preview.%'").all();
    expect(rows.length).toBeGreaterThan(0);
    const sub = hostOf(pa.url).split('.')[0]!;
    expect(JSON.stringify(rows)).not.toContain(sub);
    expect(JSON.stringify(rows)).not.toMatch(/pv-[a-z2-7]{26}/);
  });
});

describe('proxy HTTP dan WebSocket', () => {
  let pa: PreviewDto;
  let host: string;

  beforeAll(async () => {
    const list = await call(app, a, 'GET', `/api/vms/${vmA}/previews`);
    pa = (list.json().items as PreviewDto[]).find((p) => p.port === appPort)!;
    host = hostOf(pa.url);
  });

  it('GET diteruskan ke aplikasi di VM lewat tunnel SSH; Host ditulis ulang', async () => {
    const res = await raw(host, '/halaman?x=1', { headers: { 'x-forwarded-for': '6.6.6.6' } });
    expect(res.status).toBe(200);
    expect(res.headers['x-app']).toBe('yes');
    const info = JSON.parse(res.body);
    expect(info.url).toBe('/halaman?x=1');
    expect(info.host).toBe(`localhost:${appPort}`);
    expect(info.xfProto).toBe('https');
    expect(info.xfHost).toBe(host);
    expect(info.xff).not.toContain('6.6.6.6'); // header kiriman pengunjung tidak dipercaya
  });

  it('respons bebas header keamanan panel, ber-noindex, dan tidak di-cache', async () => {
    const res = await raw(host, '/');
    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['x-robots-tag']).toMatch(/noindex/);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('path /api di host preview menuju aplikasi, BUKAN API panel', async () => {
    const res = await raw(host, '/api/vms');
    expect(res.status).toBe(200);
    expect(res.headers['x-app']).toBe('yes');
    expect(JSON.parse(res.body).url).toBe('/api/vms');
    const noAuth = await raw(host, '/api/auth/me');
    expect(noAuth.headers['x-app']).toBe('yes');
  });

  it('POST dari origin preview tidak diblokir cek Origin/CSRF panel; body utuh', async () => {
    const res = await raw(host, '/kirim', {
      method: 'POST',
      body: 'halo-dunia',
      headers: { origin: `https://${host}`, 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(200);
    const info = JSON.parse(res.body);
    expect(info.method).toBe('POST');
    expect(info.body).toBe('halo-dunia');
    expect(info.origin).toBe(`https://${host}`);
  });

  it('host biasa tetap dilayani panel (bukan preview)', async () => {
    const res = await raw(`vm.${BASE}`, '/api/health');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok' });
    const ownOrigin = await raw(new URL(ORIGIN).host, '/api/health');
    expect(ownOrigin.status).toBe(200);
  });

  it('host preview tidak dikenal -> 404 netral berbahasa Indonesia, tanpa bocoran', async () => {
    const res = await raw(`pv-${'a'.repeat(26)}.${BASE}`, '/');
    expect(res.status).toBe(404);
    expect(res.body).toMatch(/Preview tidak ditemukan/);
    expect(res.body).not.toMatch(/vm-a|127\.0\.0\.1|stack|Error:/);
    expect(res.headers['x-robots-tag']).toMatch(/noindex/);
    // host dengan label salah format diperlakukan sebagai host panel biasa
    expect((await raw(`pv-ab.${BASE}`, '/api/health')).status).toBe(200);
  });

  it('WebSocket (mis. HMR Vite) diteruskan dua arah', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/hmr`, { headers: { host } });
    const msg = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout ws')), 5000);
      ws.on('open', () => ws.send('halo'));
      ws.on('message', (m) => {
        clearTimeout(t);
        resolve(m.toString());
      });
      ws.on('error', reject);
    });
    expect(msg).toBe('echo:halo');
    ws.close();
  });

  it('port tanpa aplikasi -> 502 dengan langkah berikutnya; cek port melaporkan tidak aktif', async () => {
    const r = await createPreview(a, vmA, { port: closedPort });
    const dead = r.json() as PreviewDto;
    const res = await raw(hostOf(dead.url), '/');
    expect(res.status).toBe(502);
    expect(res.body).toMatch(/Aplikasi belum berjalan/);
    expect(res.body).toMatch(/menjalankan aplikasinya/);

    const chk = await call(app, a, 'POST', `/api/vms/${vmA}/previews/${dead.id}/check`);
    expect(chk.json()).toEqual({ listening: false });
    const ok = await call(app, a, 'POST', `/api/vms/${vmA}/previews/${pa.id}/check`);
    expect(ok.json()).toEqual({ listening: true });
    await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${dead.id}`);
  });

  it('akses tercatat sebagai live untuk admin', async () => {
    const list = await call(app, admin, 'GET', '/api/admin/previews');
    const item = list.json().items.find((p: { id: string }) => p.id === pa.id);
    expect(item.live).toBe(true);
    expect(item.lastAccessAt).toBeGreaterThan(0);
  });
});

describe('pencabutan otomatis', () => {
  const open = async (host: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/hmr`, { headers: { host } });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
    return { ws, closed };
  };

  it('mencabut preview memutus WebSocket yang sedang terbuka dan alamatnya langsung 404', async () => {
    // port appPort di VM A sudah punya preview; gunakan VM B untuk preview tambahan
    const rb = await createPreview(b, vmB, { port: appPort });
    expect(rb.statusCode).toBe(201);
    const pb = rb.json() as PreviewDto;
    const host = hostOf(pb.url);

    const { closed } = await open(host);
    expect((await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${pb.id}`)).statusCode).toBe(
      200,
    );
    await closed;
    expect((await raw(host, '/')).status).toBe(404);
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pb.id)).toBeUndefined();
  });

  it('admin bisa mencabut preview milik client mana pun', async () => {
    const rb = await createPreview(b, vmB, { port: appPort });
    const pb = rb.json() as PreviewDto;
    const host = hostOf(pb.url);
    const { closed } = await open(host);
    expect((await call(app, admin, 'DELETE', `/api/admin/previews/${pb.id}`)).statusCode).toBe(200);
    await closed;
    expect((await raw(host, '/')).status).toBe(404);
  });

  it('kedaluwarsa: alamat langsung 404 walau belum disapu; sapuan menghapus baris dan memberi notifikasi', async () => {
    const rb = await createPreview(b, vmB, { port: appPort });
    const pb = rb.json() as PreviewDto;
    const host = hostOf(pb.url);
    expect((await raw(host, '/')).status).toBe(200);

    ctx.db.prepare('UPDATE previews SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, pb.id);
    expect((await raw(host, '/')).status).toBe(404);
    expect((await call(app, b, 'GET', `/api/vms/${vmB}/previews`)).json().items).toEqual([]);

    ctx.previews.sweep();
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pb.id)).toBeUndefined();
    const note = ctx.db
      .prepare("SELECT title FROM notifications WHERE user_id = ? AND type = 'preview_expired'")
      .get(userB.row.id) as { title: string } | undefined;
    expect(note?.title).toBe('Preview berakhir');
  });

  it('peringatan satu jam sebelum habis dikirim sekali', async () => {
    const rb = await createPreview(b, vmB, { port: appPort });
    const pb = rb.json() as PreviewDto;
    ctx.db
      .prepare('UPDATE previews SET expires_at = ? WHERE id = ?')
      .run(Date.now() + 30 * 60_000, pb.id);
    ctx.previews.sweep();
    ctx.previews.sweep();
    const n = ctx.db
      .prepare(
        "SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'preview_expiring'",
      )
      .get(userB.row.id) as { c: number };
    expect(n.c).toBe(1);
    await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${pb.id}`);
  });

  it('menyuspend pemilik memutus preview dan WebSocket-nya seketika', async () => {
    const rb = await createPreview(b, vmB, { port: appPort });
    const pb = rb.json() as PreviewDto;
    const host = hostOf(pb.url);
    const { closed } = await open(host);

    const res = await call(app, admin, 'PATCH', `/api/users/${userB.row.id}`, {
      status: 'suspended',
    });
    expect(res.statusCode).toBe(200);
    await closed;
    expect((await raw(host, '/')).status).toBe(404);
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pb.id)).toBeUndefined();
    await call(app, admin, 'PATCH', `/api/users/${userB.row.id}`, { status: 'active' });
  });

  it('melepas VM dari pemilik, mematikan modul, atau menghapus VM mencabut preview', async () => {
    // modul dimatikan lewat PATCH admin
    const p1 = (await createPreview(a, vmA, { port: closedPort + 5 })).json() as PreviewDto;
    const modules = Object.fromEntries(
      ['terminal', 'files', 'database', 'monitoring', 'services', 'software', 'sites'].map((m) => [
        m,
        true,
      ]),
    );
    const off = await call(app, admin, 'PATCH', `/api/vms/${vmA}`, {
      modules: { ...modules, previews: false },
    });
    expect(off.statusCode).toBe(200);
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(p1.id)).toBeUndefined();
    expect((await raw(hostOf(p1.url), '/')).status).toBe(404);
    await call(app, admin, 'PATCH', `/api/vms/${vmA}`, { modules: { ...modules, previews: true } });

    // melepas penugasan
    const p2 = (await createPreview(a, vmA, { port: closedPort + 6 })).json() as PreviewDto;
    await call(app, admin, 'PUT', `/api/vms/${vmA}/assignment`, { userId: null });
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(p2.id)).toBeUndefined();
    await call(app, admin, 'PUT', `/api/vms/${vmA}/assignment`, { userId: userA.row.id });
  });
});

describe('sshd melarang forwarding', () => {
  it('menampilkan halaman yang menjelaskan AllowTcpForwarding', async () => {
    const strict = await startFakeSsh({ forbidForwarding: true });
    try {
      const mk = await call(app, admin, 'POST', '/api/vms', {
        name: 'vm-strict',
        host: '127.0.0.1',
        sshPort: strict.port,
        sshUser: 'tester',
      });
      const vmId = mk.json().id as string;
      const u = await seedUser(built, 'c@contoh.com');
      await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: u.row.id });
      await approveHostKey(vmId);
      const c = await login(app, u);
      const pv = (await createPreview(c, vmId, { port: appPort })).json() as PreviewDto;
      const res = await raw(hostOf(pv.url), '/');
      expect(res.status).toBe(502);
      expect(res.body).toMatch(/AllowTcpForwarding/);
      const chk = await call(app, c, 'POST', `/api/vms/${vmId}/previews/${pv.id}/check`);
      expect(chk.statusCode).toBe(502);
      expect(chk.json().error).toBe('forwarding_prohibited');
    } finally {
      await strict.close();
    }
  });
});

describe('kompatibilitas klien lama', () => {
  it('PATCH modul tanpa kunci previews tidak mematikan atau menghidupkan modul itu', async () => {
    const legacy = Object.fromEntries(
      ['terminal', 'files', 'database', 'monitoring', 'services', 'software', 'sites'].map((m) => [
        m,
        true,
      ]),
    );
    const res = await call(app, admin, 'PATCH', `/api/vms/${vmA}`, { modules: legacy });
    expect(res.statusCode).toBe(200);
    expect(res.json().modules.previews).toBe(true);

    ctx.db
      .prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?')
      .run('{"previews":false}', vmA);
    const off = await call(app, admin, 'PATCH', `/api/vms/${vmA}`, { modules: legacy });
    expect(off.json().modules.previews).toBe(false);
    ctx.db.prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?').run('{"previews":true}', vmA);
  });
});

describe('port 80 dan header Host situs', () => {
  beforeAll(async () => {
    // sesi B dihapus oleh test suspend sebelumnya; login ulang dengan langkah TOTP baru
    b = await login(app, userB, 1);
  });

  it('port 80 diterima (web standar); port sistem lain tetap ditolak', async () => {
    const ok = await createPreview(b, vmB, { port: 80, hostHeader: 'Blog.Contoh.com' });
    expect(ok.statusCode).toBe(201);
    const dto = ok.json() as PreviewDto & { hostHeader: string };
    expect(dto.port).toBe(80);
    expect(dto.hostHeader).toBe('blog.contoh.com'); // dinormalisasi huruf kecil
    const bad = await createPreview(b, vmB, { port: 25 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toMatch(/80 atau antara 1024 dan 65535/);
    await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${dto.id}`);
  });

  it('hostHeader dikirim ke aplikasi sebagai Host, menggantikan localhost:port', async () => {
    const r = await createPreview(b, vmB, { port: appPort, hostHeader: 'situs.contoh.com' });
    const pv = r.json() as PreviewDto;
    const res = await raw(hostOf(pv.url), '/');
    expect(JSON.parse(res.body).host).toBe('situs.contoh.com');
    expect(JSON.parse(res.body).xfHost).toBe(hostOf(pv.url));
    await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${pv.id}`);
  });

  it('tanpa hostHeader, Host tetap localhost:port', async () => {
    const r = await createPreview(b, vmB, { port: appPort });
    const pv = r.json() as PreviewDto & { hostHeader: string | null };
    expect(pv.hostHeader).toBeNull();
    expect(JSON.parse((await raw(hostOf(pv.url), '/')).body).host).toBe(`localhost:${appPort}`);
    await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${pv.id}`);
  });
});

describe('alias alamat dan akses kata sandi', () => {
  const PW = 'sandi-rahasia-123';
  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
  const del = (id: string) => call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${id}`);

  const loginForm = (host: string, password: string, extra: Record<string, string> = {}) =>
    raw(host, '/__pv/login', {
      method: 'POST',
      body: form({ password, next: '/dashboard?x=1' }),
      headers: { ...FORM_HEADERS, origin: `https://${host}`, ...extra },
    });
  const cookieOf = (res: { headers: http.IncomingHttpHeaders }) =>
    String(res.headers['set-cookie']?.[0] ?? '').split(';')[0]!;

  it('alias murni: alamat pv-<alias>, huruf besar dinormalisasi, dan bisa dipakai langsung', async () => {
    const r = await createPreview(b, vmB, { port: appPort, alias: 'Tugas-Akhir' });
    expect(r.statusCode).toBe(201);
    const pv = r.json() as PreviewDto & { access: string };
    expect(pv.url).toBe(`https://pv-tugas-akhir.${BASE}`);
    expect(pv.access).toBe('public');
    const res = await raw(hostOf(pv.url), '/hai');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).url).toBe('/hai');
    await del(pv.id);
  });

  it('alias tidak valid atau dicadangkan ditolak dengan pesan yang jelas', async () => {
    const bad = [
      'ab',
      'a--b',
      '-abc',
      'abc-',
      'ada spasi',
      'a_b',
      'x'.repeat(31),
      'admin',
      'login',
      'www',
    ];
    for (const alias of bad) {
      const res = await createPreview(b, vmB, { port: appPort, alias });
      expect(res.statusCode, alias).toBe(400);
      expect(res.json().message, alias).toMatch(/Alias|dicadangkan/);
    }
  });

  it('alias yang sama ditolak (409), bebas lagi setelah dicabut', async () => {
    const first = await createPreview(b, vmB, { port: appPort, alias: 'demo-bersama' });
    expect(first.statusCode).toBe(201);
    const dupe = await createPreview(a, vmA, { port: closedPort + 9, alias: 'demo-bersama' });
    expect(dupe.statusCode).toBe(409);
    expect(dupe.json().error).toBe('alias_taken');
    await del((first.json() as PreviewDto).id);
    const again = await createPreview(a, vmA, { port: closedPort + 9, alias: 'demo-bersama' });
    expect(again.statusCode).toBe(201);
    await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${(again.json() as PreviewDto).id}`);
  });

  it('mode kata sandi: wajib diisi dan minimal 8 karakter', async () => {
    const none = await createPreview(b, vmB, { port: appPort, access: 'password' });
    expect(none.statusCode).toBe(400);
    expect(none.json().message).toMatch(/kata sandi/i);
    const short = await createPreview(b, vmB, {
      port: appPort,
      access: 'password',
      password: 'pendek',
    });
    expect(short.statusCode).toBe(400);
    expect(short.json().message).toMatch(/minimal 8/);
  });

  describe('gerbang kata sandi', () => {
    let pv: PreviewDto & { access: string };
    let host: string;

    beforeAll(async () => {
      const r = await createPreview(b, vmB, {
        port: appPort,
        alias: 'dosen-uji',
        access: 'password',
        password: PW,
      });
      expect(r.statusCode).toBe(201);
      pv = r.json() as typeof pv;
      host = hostOf(pv.url);
    });
    afterAll(async () => {
      await del(pv.id);
    });

    it('tanpa kata sandi: halaman login (browser) atau 401 polos, aplikasi tidak tersentuh', async () => {
      const page = await raw(host, '/', { headers: { accept: 'text/html' } });
      expect(page.status).toBe(401);
      expect(page.body).toMatch(/Preview dilindungi/);
      expect(page.body).toMatch(/type="password"/);
      expect(page.headers['x-robots-tag']).toMatch(/noindex/);
      expect(page.headers['set-cookie']).toBeUndefined();

      const api = await raw(host, '/data.json', { headers: { accept: 'application/json' } });
      expect(api.status).toBe(401);
      expect(api.headers['x-app']).toBeUndefined();
      const post = await raw(host, '/kirim', { method: 'POST', body: 'x' });
      expect(post.status).toBe(401);
      expect(post.headers['x-app']).toBeUndefined();
    });

    it('WebSocket tanpa cookie ditolak 401', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/hmr`, { headers: { host } });
      const status = await new Promise<number>((resolve, reject) => {
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('open', () => reject(new Error('seharusnya ditolak')));
        ws.on('error', () => undefined);
        setTimeout(() => reject(new Error('timeout')), 5000);
      });
      expect(status).toBe(401);
    });

    it('kata sandi salah -> 401 tanpa cookie; benar -> 303, cookie HttpOnly, redirect ke path aman', async () => {
      const bad = await loginForm(host, 'salah-semua');
      expect(bad.status).toBe(401);
      expect(bad.body).toMatch(/Kata sandi salah/);
      expect(bad.headers['set-cookie']).toBeUndefined();

      const ok = await loginForm(host, PW);
      expect(ok.status).toBe(303);
      expect(ok.headers.location).toBe('/dashboard?x=1');
      const setCookie = String(ok.headers['set-cookie']?.[0]);
      expect(setCookie).toMatch(/^pv_access=/);
      expect(setCookie).toMatch(/HttpOnly/);
      expect(setCookie).toMatch(/SameSite=Lax/);
      expect(setCookie).not.toContain(PW);
    });

    it('dengan cookie: HTTP dan WebSocket diteruskan; cookie akses tidak bocor ke aplikasi', async () => {
      const cookie = cookieOf(await loginForm(host, PW));
      const res = await raw(host, '/halaman', {
        headers: { cookie: `${cookie}; tema=gelap`, accept: 'text/html' },
      });
      expect(res.status).toBe(200);
      expect(res.headers['x-app']).toBe('yes');
      const seen = JSON.parse(res.body).cookie as string;
      expect(seen).toBe('tema=gelap');
      expect(seen).not.toContain('pv_access');

      const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/hmr`, { headers: { host, cookie } });
      const msg = await new Promise<string>((resolve, reject) => {
        ws.on('open', () => ws.send('rahasia'));
        ws.on('message', (m) => resolve(m.toString()));
        ws.on('error', reject);
        setTimeout(() => reject(new Error('timeout')), 5000);
      });
      expect(msg).toBe('echo:rahasia');
      ws.close();
    });

    it('open redirect dicegah dan form dari origin lain ditolak', async () => {
      const evil = await raw(host, '/__pv/login', {
        method: 'POST',
        body: form({ password: PW, next: '//evil.example/x' }),
        headers: { ...FORM_HEADERS, origin: `https://${host}` },
      });
      expect(evil.status).toBe(303);
      expect(evil.headers.location).toBe('/');

      const cross = await loginForm(host, PW, { origin: 'https://evil.example' });
      expect(cross.status).toBe(403);
      expect(cross.headers['set-cookie']).toBeUndefined();
    });

    it('cookie terikat ke satu preview: tidak berlaku di preview lain', async () => {
      const cookie = cookieOf(await loginForm(host, PW));
      const other = await createPreview(b, vmB, {
        port: closedPort + 11,
        access: 'password',
        password: 'sandi-lain-456',
      });
      const otherDto = other.json() as PreviewDto;
      const res = await raw(hostOf(otherDto.url), '/', {
        headers: { cookie, accept: 'text/html' },
      });
      expect(res.status).toBe(401);
      await del(otherDto.id);
    });

    it('mengganti kata sandi mematikan cookie lama; mode publik membuka gerbang; bisa dikunci lagi', async () => {
      const cookie = cookieOf(await loginForm(host, PW));
      expect((await raw(host, '/', { headers: { cookie } })).status).toBe(200);

      const change = await call(app, b, 'POST', `/api/vms/${vmB}/previews/${pv.id}/access`, {
        access: 'password',
        password: 'sandi-baru-789',
      });
      expect(change.statusCode).toBe(200);
      expect(JSON.stringify(change.json())).not.toMatch(/sandi-baru|argon2|password_hash/);
      expect((await raw(host, '/', { headers: { cookie } })).status).toBe(401);
      expect((await loginForm(host, PW)).status).toBe(401); // sandi lama tidak berlaku
      const fresh = cookieOf(await loginForm(host, 'sandi-baru-789'));
      expect((await raw(host, '/', { headers: { cookie: fresh } })).status).toBe(200);

      await call(app, b, 'POST', `/api/vms/${vmB}/previews/${pv.id}/access`, { access: 'public' });
      expect((await raw(host, '/')).status).toBe(200);

      await call(app, b, 'POST', `/api/vms/${vmB}/previews/${pv.id}/access`, {
        access: 'password',
        password: PW,
      });
      expect((await raw(host, '/', { headers: { accept: 'text/html' } })).status).toBe(401);
      expect((await raw(host, '/', { headers: { cookie: fresh } })).status).toBe(401);
    });

    it('client lain tidak bisa mengubah akses preview ini (404), tanpa login 401', async () => {
      const url = `/api/vms/${vmB}/previews/${pv.id}/access`;
      expect((await call(app, a, 'POST', url, { access: 'public' })).statusCode).toBe(404);
      expect((await call(app, null, 'POST', url, { access: 'public' })).statusCode).toBe(401);
      expect((await raw(host, '/', { headers: { accept: 'text/html' } })).status).toBe(401);
    });

    it('kata sandi dan hash tidak pernah muncul di respons API, audit, atau notifikasi', async () => {
      const list = await call(app, b, 'GET', `/api/vms/${vmB}/previews`);
      const adminList = await call(app, admin, 'GET', '/api/admin/previews');
      for (const body of [list.body, adminList.body]) {
        expect(body).not.toMatch(/argon2|password_hash|sandi-rahasia|sandi-baru|sandi-lain/);
      }
      const dump = JSON.stringify([
        ctx.db.prepare('SELECT * FROM audit_logs').all(),
        ctx.db.prepare('SELECT * FROM notifications').all(),
      ]);
      expect(dump).not.toMatch(/sandi-rahasia|sandi-baru|sandi-lain|argon2/);
      const item = adminList.json().items.find((p: { id: string }) => p.id === pv.id);
      expect(item.access).toBe('password');
    });
  });

  it('batas percobaan kata sandi: setelah 8 percobaan per IP, sandi benar pun ditolak (429)', async () => {
    const r = await createPreview(b, vmB, { port: appPort, access: 'password', password: PW });
    const dto = r.json() as PreviewDto;
    const host = hostOf(dto.url);
    const results: number[] = [];
    for (let i = 0; i < 8; i++) results.push((await loginForm(host, `tebakan-${i}`)).status);
    expect(results.every((s) => s === 401)).toBe(true);
    const locked = await loginForm(host, PW);
    expect(locked.status).toBe(429);
    expect(locked.headers['set-cookie']).toBeUndefined();
    await del(dto.id);
  });
});

describe('batas tebakan alias', () => {
  it('IP yang terus membuka alamat preview tak dikenal akhirnya diperlambat (429)', async () => {
    let limited = 0;
    for (let i = 0; i < 60 && !limited; i++) {
      const res = await raw(`pv-tidak-ada-${i}.${BASE}`, '/');
      if (res.status === 429) limited = i;
      else expect(res.status).toBe(404);
    }
    expect(limited).toBeGreaterThan(0);
  });
});

describe('masa berlaku diatur admin', () => {
  let pv: PreviewDto & { permanent: boolean };

  beforeAll(async () => {
    const r = await createPreview(a, vmA, { port: closedPort + 20, ttlHours: 1 });
    expect(r.statusCode).toBe(201);
    pv = r.json() as typeof pv;
    expect(pv.permanent).toBe(false);
  });
  afterAll(async () => {
    await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${pv.id}`);
  });

  const setExpiry = (c: Client, duration: unknown) =>
    call(app, c, 'POST', `/api/admin/previews/${pv.id}/expiry`, { duration });

  it('hanya admin yang bisa mengubah masa berlaku (client 403, tanpa login 401)', async () => {
    expect((await setExpiry(a, '30d')).statusCode).toBe(403);
    expect((await setExpiry(b, 'permanent')).statusCode).toBe(403);
    expect(
      (await call(app, null, 'POST', `/api/admin/previews/${pv.id}/expiry`, {})).statusCode,
    ).toBe(401);
  });

  it('pilihan tidak dikenal ditolak; id tidak ada -> 404', async () => {
    for (const d of ['7d', '1y', 'selamanya', '', null, 30]) {
      expect((await setExpiry(admin, d)).statusCode, String(d)).toBe(400);
    }
    const missing = await call(app, admin, 'POST', `/api/admin/previews/${randomUUID()}/expiry`, {
      duration: '30d',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('1 bulan: berlaku 30 hari dari sekarang, pemilik diberi notifikasi, audit tercatat', async () => {
    const res = await setExpiry(admin, '30d');
    expect(res.statusCode).toBe(200);
    const dto = res.json() as typeof pv;
    expect(dto.permanent).toBe(false);
    expect(dto.expiresAt).toBeGreaterThan(Date.now() + 29.9 * 86_400_000);
    expect(dto.expiresAt).toBeLessThan(Date.now() + 30.1 * 86_400_000);
    const note = ctx.db
      .prepare(
        "SELECT message FROM notifications WHERE user_id = ? AND type = 'preview_expiry' ORDER BY created_at DESC",
      )
      .get(userA.row.id) as { message: string };
    expect(note.message).toMatch(/30 hari/);
    const audit = ctx.db
      .prepare("SELECT meta FROM audit_logs WHERE action = 'preview.expiry' ORDER BY id DESC")
      .get() as {
      meta: string;
    };
    expect(JSON.parse(audit.meta)).toMatchObject({ duration: '30d', byAdmin: true });
  });

  it('perpanjang oleh client tidak pernah memperpendek masa berlaku yang lebih lama', async () => {
    const before = (await call(app, a, 'GET', `/api/vms/${vmA}/previews`))
      .json()
      .items.find((p: PreviewDto) => p.id === pv.id);
    const res = await call(app, a, 'POST', `/api/vms/${vmA}/previews/${pv.id}/extend`, {
      ttlHours: 1,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().expiresAt).toBeGreaterThanOrEqual(before.expiresAt);
  });

  it('permanen: tampil permanen, tidak ikut disapu, dan client tidak bisa memperpanjang (409)', async () => {
    const res = await setExpiry(admin, 'permanent');
    expect(res.statusCode).toBe(200);
    expect(res.json().permanent).toBe(true);

    ctx.previews.sweep();
    const list = await call(app, a, 'GET', `/api/vms/${vmA}/previews`);
    const item = list.json().items.find((p: PreviewDto) => p.id === pv.id);
    expect(item.permanent).toBe(true);

    const extend = await call(app, a, 'POST', `/api/vms/${vmA}/previews/${pv.id}/extend`, {
      ttlHours: 5,
    });
    expect(extend.statusCode).toBe(409);
    expect(extend.json().error).toBe('preview_permanent');

    const adminList = await call(app, admin, 'GET', '/api/admin/previews');
    expect(
      adminList.json().items.find((p: PreviewDto & { permanent: boolean }) => p.id === pv.id)
        .permanent,
    ).toBe(true);
  });

  it('bisa diturunkan lagi ke masa berlaku terbatas, dan tetap bisa dicabut', async () => {
    const res = await setExpiry(admin, '90d');
    expect(res.json().permanent).toBe(false);
    expect(res.json().expiresAt).toBeLessThan(Date.now() + 91 * 86_400_000);
  });
});

describe('preview mengikuti masa sewa', () => {
  /** Pastikan VM punya sewa (paket 1 bulan bila belum), lalu atur kebijakan preview-nya. */
  const setBilling = async (
    vmId: string,
    opts: { previewMode?: 'follow' | 'permanent'; previewExtraMonths?: number } = {},
  ) => {
    const d = await call(app, admin, 'GET', `/api/admin/billing/vms/${vmId}`);
    if (!d.json().configured)
      await call(app, admin, 'POST', `/api/admin/billing/vms/${vmId}/periods`, { months: 1 });
    return call(app, admin, 'PUT', `/api/admin/billing/vms/${vmId}`, {
      startedAt: '2026-01-01',
      monthlyPrice: 1000,
      previewMode: opts.previewMode ?? 'follow',
      previewExtraMonths: opts.previewExtraMonths ?? 0,
      note: '',
    });
  };

  it('batas preview dipotong ke akhir sewa; habis: tidak bisa buat/perpanjang dan sapuan menghentikannya', async () => {
    const day = 86_400_000;
    // sewa A tinggal ~2 hari: preview 24 jam masih muat, 168 jam dipotong ke akhir sewa
    await setBilling(vmA);
    const until = Date.now() + 2 * day;
    ctx.db.prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?').run(until, vmA);

    const r = await createPreview(a, vmA, { port: appPort, ttlHours: 168 });
    expect(r.statusCode).toBe(201);
    const pv = r.json() as PreviewDto;
    expect(pv.expiresAt).toBe(until);
    const list = (await call(app, a, 'GET', `/api/vms/${vmA}/previews`)).json();
    expect(list.rentalUntil).toBe(until);

    // sewa habis: sapuan menghentikan preview dan memberi notifikasi
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?')
      .run(Date.now() - 1000, vmA);
    ctx.previews.sweep();
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pv.id)).toBeUndefined();
    const note = ctx.db
      .prepare(
        "SELECT title FROM notifications WHERE user_id = ? AND type = 'preview_rental_ended'",
      )
      .get(userA.row.id) as { title: string } | undefined;
    expect(note?.title).toBe('Preview dihentikan');

    const again = await createPreview(a, vmA, { port: appPort });
    expect(again.statusCode).toBe(403);
    expect(again.json().error).toBe('rental_ended');
  });

  it('bulan tambahan dari admin memperpanjang batas; mode permanen membebaskan preview dari sewa', async () => {
    const day = 86_400_000;
    await setBilling(vmA, { previewMode: 'follow', previewExtraMonths: 2 });
    // sewa habis kemarin, tetapi ada 2 bulan tambahan: preview masih boleh dibuat
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?')
      .run(Date.now() - day, vmA);
    const r = await createPreview(a, vmA, { port: appPort });
    expect(r.statusCode).toBe(201);
    const pv = r.json() as PreviewDto;
    ctx.previews.sweep();
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pv.id)).toBeTruthy();

    await setBilling(vmA, { previewMode: 'permanent' });
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?')
      .run(Date.now() - 400 * day, vmA);
    ctx.previews.sweep();
    expect(ctx.db.prepare('SELECT 1 x FROM previews WHERE id = ?').get(pv.id)).toBeTruthy();
    await call(app, a, 'DELETE', `/api/vms/${vmA}/previews/${pv.id}`);
    ctx.db.prepare('DELETE FROM vm_billing WHERE vm_id = ?').run(vmA);
  });

  it('client lain tanpa data sewa tidak terpengaruh', async () => {
    const r = await createPreview(b, vmB, { port: appPort });
    expect(r.statusCode).toBe(201);
    await call(app, b, 'DELETE', `/api/vms/${vmB}/previews/${(r.json() as PreviewDto).id}`);
  });
});
