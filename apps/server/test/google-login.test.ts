import { createHash } from 'node:crypto';
import { generateSync } from 'otplib';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  call,
  login,
  makeApp,
  ORIGIN,
  PASSWORD,
  seedUser,
  testEnv,
  type Client,
  type TestUser,
} from './helpers.js';

const CLIENT_ID = 'uji-123.apps.googleusercontent.com';
const SECRET = 'rahasia-google-uji-123456';
const built = await makeApp(false, {
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: SECRET,
});
const { app, ctx } = built;
afterAll(() => app.close());
afterEach(() => vi.unstubAllGlobals());

const CALLBACK = '/api/auth/google/callback';

type Res = { statusCode: number; headers: Record<string, unknown> };

/** Nilai `nama=isi` dari header set-cookie, atau undefined. */
function setCookie(res: Res, name: string): string | undefined {
  const raw = res.headers['set-cookie'];
  const all = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  return all.map(String).find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`));
}
const pair = (c: string) => c.split(';')[0]!;

interface Started {
  cookie: string;
  rawCookie: string;
  params: URLSearchParams;
}

function started(res: Res & { json(): unknown }): Started {
  expect(res.statusCode).toBe(200);
  const url = new URL((res.json() as { url: string }).url);
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  const rawCookie = setCookie(res, 'goauth')!;
  return { cookie: pair(rawCookie), rawCookie, params: url.searchParams };
}

const startLogin = async () =>
  started(
    await app.inject({
      method: 'POST',
      url: '/api/auth/google/login',
      headers: { origin: ORIGIN },
      payload: {},
    }),
  );
const startLink = async (c: Client, body: object = {}) =>
  started(await call(app, c, 'POST', '/api/auth/google/link', body));

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** Ganti fetch ke endpoint token Google dengan balasan palsu untuk proses `s`. */
function fakeGoogle(s: Started, sub: string, over: Record<string, unknown> = {}) {
  const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async () => {
    const claims = {
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: s.params.get('nonce'),
      sub,
      email: `${sub}@gmail.com`,
      ...over,
    };
    return Response.json({ id_token: `${b64({ alg: 'RS256' })}.${b64(claims)}.tanda` });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Kembalinya browser dari Google: tanpa cookie sesi (SameSite=Strict), hanya cookie pengikat. */
const callback = (s: Started, opts: { cookie?: string | null; query?: string } = {}) => {
  const cookie = opts.cookie === undefined ? s.cookie : opts.cookie;
  const state = s.params.get('state')!;
  return app.inject({
    method: 'GET',
    url: `${CALLBACK}?state=${state}&${opts.query ?? 'code=kode-uji'}`,
    headers: cookie ? { cookie } : {},
  });
};

const subOf = (u: TestUser) =>
  (
    ctx.db.prepare('SELECT google_sub FROM users WHERE id = ?').get(u.row.id) as {
      google_sub: string | null;
    }
  ).google_sub;

const forceLink = (u: TestUser, sub: string) =>
  ctx.db
    .prepare('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?')
    .run(sub, `${sub}@gmail.com`, u.row.id);

async function googleLogin(sub: string) {
  const s = await startLogin();
  fakeGoogle(s, sub);
  return callback(s);
}

describe('konfigurasi', () => {
  it('tanpa env Google, fitur mati', async () => {
    const off = await makeApp();
    const cfg = await off.app.inject({ method: 'GET', url: '/api/auth/google/config' });
    expect(cfg.json()).toEqual({ enabled: false });
    const res = await off.app.inject({
      method: 'POST',
      url: '/api/auth/google/login',
      headers: { origin: ORIGIN },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    await off.app.close();
  });

  it('menolak env yang hanya diisi separuh, tanpa membocorkan nilainya', () => {
    expect(() => testEnv({ GOOGLE_CLIENT_ID: CLIENT_ID })).toThrow(/GOOGLE_CLIENT_SECRET/);
    expect(() => testEnv({ GOOGLE_CLIENT_SECRET: SECRET })).toThrow(/keduanya/);
    try {
      testEnv({ GOOGLE_CLIENT_SECRET: SECRET });
    } catch (e) {
      expect((e as Error).message).not.toContain(SECRET);
    }
  });
});

describe('menyambungkan lalu masuk dengan Google', () => {
  it('alur penuh: sambungkan, masuk Google, tetap wajib authenticator', async () => {
    const u = await seedUser(built, 'alur@contoh.com');
    const c = await login(app, u);

    const link = await startLink(c);
    expect(link.params.get('client_id')).toBe(CLIENT_ID);
    expect(link.params.get('redirect_uri')).toBe(`${ORIGIN}${CALLBACK}`);
    expect(link.params.get('scope')).toBe('openid email');
    expect(link.params.get('code_challenge_method')).toBe('S256');
    expect(link.rawCookie).toMatch(/HttpOnly/i);
    expect(link.rawCookie).toMatch(/SameSite=Lax/i);

    const fetchMock = fakeGoogle(link, 'sub-alur');
    const linked = await callback(link);
    expect(linked.statusCode).toBe(302);
    expect(linked.headers.location).toBe('/account?google=linked');
    expect(subOf(u)).toBe('sub-alur');

    // Penukaran kode memakai PKCE yang cocok dengan challenge di URL.
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://oauth2.googleapis.com/token');
    const sent = new URLSearchParams(init.body);
    expect(sent.get('client_secret')).toBe(SECRET);
    expect(createHash('sha256').update(sent.get('code_verifier')!).digest('base64url')).toBe(
      link.params.get('code_challenge'),
    );

    const me = (await call(app, c, 'GET', '/api/auth/me')).json();
    expect(me.user).toMatchObject({ googleLinked: true, googleEmail: 'sub-alur@gmail.com' });
    expect(JSON.stringify(me)).not.toContain('"sub-alur"');

    const back = await googleLogin('sub-alur');
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe('/login/2fa');
    const sid = pair(setCookie(back, 'sid')!);
    expect(setCookie(back, 'sid')).toMatch(/SameSite=Strict/i);

    const pending = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: sid },
    });
    expect(pending.json().stage).toBe('pending_2fa');
    const early = await app.inject({ method: 'GET', url: '/api/vms', headers: { cookie: sid } });
    expect(early.statusCode).toBe(401);

    const code = generateSync({
      secret: u.totpSecret,
      epoch: Math.floor(Date.now() / 1000) + 30,
    });
    const verified = await app.inject({
      method: 'POST',
      url: '/api/auth/2fa/verify',
      headers: { origin: ORIGIN, cookie: sid, 'x-csrf-token': pending.json().csrfToken },
      payload: { code },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().stage).toBe('active');
  });

  it('akun Google yang tidak tersambung ditolak dan tidak membuat akun', async () => {
    const count = () =>
      (ctx.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
    const before = count();
    const res = await googleLogin('sub-orang-asing');
    expect(res.headers.location).toBe('/login?google=unlinked');
    expect(setCookie(res, 'sid')).toBeUndefined();
    expect(count()).toBe(before);
  });
});

describe('state dan klaim', () => {
  it('proses hanya bisa diselesaikan browser yang memulai, dan sekali saja', async () => {
    const u = await seedUser(built, 'state@contoh.com');
    const c = await login(app, u);
    const link = await startLink(c);
    const fetchMock = fakeGoogle(link, 'sub-korban');

    // Penyerang menyodorkan URL prosesnya ke browser lain: tanpa cookie / cookie milik proses lain.
    const other = await startLogin();
    for (const cookie of [null, other.cookie]) {
      const res = await callback(link, { cookie });
      expect(res.headers.location).toBe('/login?google=expired');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(subOf(u)).toBeNull();

    expect((await callback(link)).headers.location).toBe('/account?google=linked');
    expect((await callback(link)).headers.location).toBe('/login?google=expired');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nonce', { nonce: 'lain' }],
    ['aud', { aud: 'aplikasi-lain' }],
    ['iss', { iss: 'https://jahat.example' }],
    ['exp', { exp: 1 }],
    ['sub', { sub: '' }],
  ])('ID token dengan %s salah ditolak', async (name, over) => {
    const u = await seedUser(built, `klaim-${name}@contoh.com`);
    forceLink(u, `sub-klaim-${name}`);
    const s = await startLogin();
    fakeGoogle(s, `sub-klaim-${name}`, over);
    const res = await callback(s);
    expect(res.headers.location).toBe('/login?google=failed');
    expect(setCookie(res, 'sid')).toBeUndefined();
  });

  it('Google tidak terjangkau, kredensial salah, dan dibatalkan pengguna', async () => {
    const a = await startLogin();
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    expect((await callback(a)).headers.location).toBe('/login?google=unreachable');

    const b = await startLogin();
    vi.stubGlobal('fetch', async () => Response.json({ error: 'invalid_client' }, { status: 401 }));
    expect((await callback(b)).headers.location).toBe('/login?google=misconfigured');

    const c = await startLogin();
    const res = await callback(c, { query: 'error=access_denied' });
    expect(res.headers.location).toBe('/login?google=cancelled');
  });
});

describe('siapa yang boleh', () => {
  it('admin tidak bisa menyambungkan maupun masuk lewat Google', async () => {
    const admin = await seedUser(built, 'bos@contoh.com', 'admin');
    const c = await login(app, admin);
    const res = await call(app, c, 'POST', '/api/auth/google/link', {});
    expect(res.statusCode).toBe(403);

    forceLink(admin, 'sub-admin');
    const back = await googleLogin('sub-admin');
    expect(back.headers.location).toBe('/login?google=rejected');
    expect(setCookie(back, 'sid')).toBeUndefined();
  });

  it('akun ditangguhkan, terkunci, tanpa 2FA, atau saat maintenance ditolak', async () => {
    const sus = await seedUser(built, 'sus@contoh.com');
    forceLink(sus, 'sub-sus');
    ctx.db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(sus.row.id);
    expect((await googleLogin('sub-sus')).headers.location).toBe('/login?google=rejected');

    const lock = await seedUser(built, 'lock@contoh.com');
    forceLink(lock, 'sub-lock');
    ctx.db
      .prepare('UPDATE users SET locked_until = ? WHERE id = ?')
      .run(Date.now() + 60_000, lock.row.id);
    expect((await googleLogin('sub-lock')).headers.location).toBe('/login?google=rejected');

    const no2fa = await seedUser(built, 'no2fa@contoh.com', 'client', false);
    forceLink(no2fa, 'sub-no2fa');
    const r = await googleLogin('sub-no2fa');
    expect(r.headers.location).toBe('/login?google=no_2fa');
    expect(setCookie(r, 'sid')).toBeUndefined();

    const m = await seedUser(built, 'mnt@contoh.com');
    forceLink(m, 'sub-mnt');
    ctx.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('maintenance', JSON.stringify({ enabled: true }), Date.now());
    expect((await googleLogin('sub-mnt')).headers.location).toBe('/login?google=maintenance');
    ctx.db.prepare("DELETE FROM app_settings WHERE key = 'maintenance'").run();
  });

  it('satu akun Google tidak bisa dipakai dua akun panel', async () => {
    const a = await seedUser(built, 'pemilik-g@contoh.com');
    const b = await seedUser(built, 'peniru-g@contoh.com');
    forceLink(a, 'sub-satu');
    const s = await startLink(await login(app, b));
    fakeGoogle(s, 'sub-satu');
    expect((await callback(s)).headers.location).toBe('/account?google=in_use');
    expect(subOf(a)).toBe('sub-satu');
    expect(subOf(b)).toBeNull();
  });

  it('sesi lama wajib mengetik password untuk menyambungkan', async () => {
    const u = await seedUser(built, 'lama@contoh.com');
    const c = await login(app, u);
    ctx.db
      .prepare('UPDATE sessions SET created_at = ? WHERE user_id = ?')
      .run(Date.now() - 11 * 60_000, u.row.id);

    const none = await call(app, c, 'POST', '/api/auth/google/link', {});
    expect(none.statusCode).toBe(403);
    expect(none.json().error).toBe('password_required');
    const wrong = await call(app, c, 'POST', '/api/auth/google/link', {
      password: 'password-yang-salah',
    });
    expect(wrong.statusCode).toBe(400);
    await startLink(c, { password: PASSWORD });
  });

  it('logout di tengah proses membatalkan penyambungan', async () => {
    const u = await seedUser(built, 'keluar@contoh.com');
    const c = await login(app, u);
    const s = await startLink(c);
    fakeGoogle(s, 'sub-keluar');
    await call(app, c, 'POST', '/api/auth/logout', {});
    expect((await callback(s)).headers.location).toBe('/login?google=expired');
    expect(subOf(u)).toBeNull();
  });

  it('butuh login, CSRF, dan Origin yang benar', async () => {
    const anon = await call(app, null, 'POST', '/api/auth/google/link', {});
    expect(anon.statusCode).toBe(401);
    const c = await login(app, await seedUser(built, 'csrfg@contoh.com'));
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/auth/google/link',
      headers: { origin: ORIGIN, cookie: c.cookie },
      payload: {},
    });
    expect(noCsrf.statusCode).toBe(403);
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/auth/google/login',
      headers: { origin: 'https://jahat.example' },
      payload: {},
    });
    expect(foreign.statusCode).toBe(403);
  });
});

describe('memutus sambungan', () => {
  it('pengguna memutus miliknya sendiri saja', async () => {
    const a = await seedUser(built, 'putus-a@contoh.com');
    const b = await seedUser(built, 'putus-b@contoh.com');
    forceLink(a, 'sub-pa');
    forceLink(b, 'sub-pb');
    const res = await call(app, await login(app, a), 'POST', '/api/auth/google/unlink', {});
    expect(res.statusCode).toBe(200);
    expect(subOf(a)).toBeNull();
    expect(subOf(b)).toBe('sub-pb');
  });

  it('client tidak bisa memutus milik orang lain; admin bisa, sekalian memutus sesinya', async () => {
    const victim = await seedUser(built, 'korban@contoh.com');
    forceLink(victim, 'sub-v');
    const victimClient = await login(app, victim);
    const attacker = await login(app, await seedUser(built, 'usil@contoh.com'));
    const url = `/api/users/${victim.row.id}/unlink-google`;
    expect((await call(app, attacker, 'POST', url, {})).statusCode).toBe(403);
    expect(subOf(victim)).toBe('sub-v');

    const admin = await login(app, await seedUser(built, 'bos2@contoh.com', 'admin'));
    expect((await call(app, admin, 'POST', url, {})).statusCode).toBe(200);
    expect(subOf(victim)).toBeNull();
    expect((await call(app, victimClient, 'GET', '/api/auth/me')).statusCode).toBe(401);
  });

  it('reset password dan reset 2FA oleh admin ikut melepas Google', async () => {
    const admin = await login(app, await seedUser(built, 'bos3@contoh.com', 'admin'));
    const a = await seedUser(built, 'reset-pw@contoh.com');
    const b = await seedUser(built, 'reset-2fa@contoh.com');
    forceLink(a, 'sub-rp');
    forceLink(b, 'sub-r2');
    const pw = await call(app, admin, 'POST', `/api/users/${a.row.id}/reset-password`, {
      password: 'password-baru-panjang-1',
    });
    const tf = await call(app, admin, 'POST', `/api/users/${b.row.id}/reset-2fa`, {});
    expect([pw.statusCode, tf.statusCode]).toEqual([200, 200]);
    expect(subOf(a)).toBeNull();
    expect(subOf(b)).toBeNull();
  });

  it('audit mencatat tanpa secret, kode, maupun token', async () => {
    const rows = ctx.db
      .prepare("SELECT * FROM audit_logs WHERE action LIKE '%google%'")
      .all() as object[];
    expect(rows.length).toBeGreaterThan(5);
    const dump = JSON.stringify(rows);
    for (const secret of [SECRET, 'kode-uji', 'tanda']) expect(dump).not.toContain(secret);
  });
});
