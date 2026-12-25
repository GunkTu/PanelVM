import { afterAll, describe, expect, it } from 'vitest';
import { call, login, makeApp, ORIGIN, seedUser } from './helpers.js';

const built = await makeApp();
const { app } = built;
afterAll(async () => {
  await app.close();
});

describe('POST /api/auth/tour', () => {
  it('menandai hanya akun sendiri; tanpa login 401; tanpa CSRF ditolak', async () => {
    const a = await login(app, await seedUser(built, 'a@contoh.com'));
    const b = await login(app, await seedUser(built, 'b@contoh.com'));
    const done = async (c: typeof a) =>
      (await call(app, c, 'GET', '/api/auth/me')).json().user.tourDone as boolean;
    expect(await done(a)).toBe(false);

    expect((await call(app, null, 'POST', '/api/auth/tour', {})).statusCode).toBe(401);
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/auth/tour',
      headers: { origin: ORIGIN, cookie: a.cookie },
      payload: {},
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(await done(a)).toBe(false);

    // ID dari browser diabaikan
    expect(
      (await call(app, a, 'POST', '/api/auth/tour', { userId: 'orang-lain' })).statusCode,
    ).toBe(200);
    expect(await done(a)).toBe(true);
    expect(await done(b)).toBe(false);
  });
});
