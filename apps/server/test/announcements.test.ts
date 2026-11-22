import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, login, makeApp, seedUser, type Client, type TestUser } from './helpers.js';

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, userA: Client, userB: Client;
let userAU: TestUser;

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  userAU = await seedUser(built, 'a@contoh.com');
  userA = await login(app, userAU);
  userB = await login(app, await seedUser(built, 'b@contoh.com'));
});
afterAll(async () => {
  await app.close();
});

const create = (body: Record<string, unknown>) =>
  call(app, admin, 'POST', '/api/admin/announcements', body);
const pending = async (c: Client) =>
  (await call(app, c, 'GET', '/api/announcements/pending')).json().items as {
    id: string;
    title: string;
    body: string;
    viewsLeft: number;
  }[];
const seen = (c: Client, ids: string[]) => call(app, c, 'POST', '/api/announcements/seen', { ids });

describe('admin: mengelola pengumuman', () => {
  it('hanya admin; masukan divalidasi', async () => {
    const ok = { title: 'Fitur baru', body: 'File Manager baru dengan salin dan tempel.' };
    expect((await call(app, null, 'POST', '/api/admin/announcements', ok)).statusCode).toBe(401);
    expect((await call(app, userA, 'POST', '/api/admin/announcements', ok)).statusCode).toBe(403);
    expect((await call(app, userA, 'GET', '/api/admin/announcements')).statusCode).toBe(403);
    for (const bad of [
      {},
      { title: 'ab', body: 'isi cukup panjang' },
      { title: 'Judul', body: 'x' },
      { title: 'x'.repeat(121), body: 'isi cukup panjang' },
      { title: 'Judul', body: 'x'.repeat(4001) },
      { ...ok, maxViews: 0 },
      { ...ok, maxViews: 21 },
      { ...ok, maxViews: 2.5 },
    ])
      expect((await create(bad)).statusCode, JSON.stringify(bad).slice(0, 50)).toBe(400);
    const r = await create(ok);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ title: 'Fitur baru', maxViews: 3, active: true, seenBy: 0 });
    ctx.db.prepare('DELETE FROM announcements').run();
  });

  it('ubah, nonaktifkan, hapus; id asing 404; patch kosong ditolak', async () => {
    const a = (await create({ title: 'Judul awal', body: 'isi awal pengumuman' })).json();
    expect(
      (await call(app, admin, 'PATCH', `/api/admin/announcements/${a.id}`, {})).statusCode,
    ).toBe(400);
    const p = await call(app, admin, 'PATCH', `/api/admin/announcements/${a.id}`, {
      title: 'Judul baru',
      maxViews: 5,
    });
    expect(p.json()).toMatchObject({
      title: 'Judul baru',
      maxViews: 5,
      body: 'isi awal pengumuman',
    });
    expect(
      (
        await call(app, admin, 'PATCH', `/api/admin/announcements/${crypto.randomUUID()}`, {
          title: 'Judul baru',
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await call(app, userA, 'PATCH', `/api/admin/announcements/${a.id}`, { active: false }))
        .statusCode,
    ).toBe(403);
    expect((await call(app, userA, 'DELETE', `/api/admin/announcements/${a.id}`)).statusCode).toBe(
      403,
    );
    expect((await call(app, admin, 'DELETE', `/api/admin/announcements/${a.id}`)).statusCode).toBe(
      200,
    );
    expect(ctx.db.prepare('SELECT COUNT(*) c FROM announcements').get()).toEqual({ c: 0 });
    const audit = JSON.stringify(
      ctx.db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'announcement.%'").all(),
    );
    expect(audit).toContain('announcement.create');
    expect(audit).toContain('announcement.update');
    expect(audit).toContain('announcement.delete');
  });
});

describe('pengguna: tampil terbatas', () => {
  it('tanpa login 401; hanya yang aktif muncul, terbaru dulu, maksimal 3', async () => {
    expect((await call(app, null, 'GET', '/api/announcements/pending')).statusCode).toBe(401);
    expect(await pending(userA)).toEqual([]);
    for (let i = 1; i <= 4; i++) {
      await create({ title: `Pengumuman ${i}`, body: `isi pengumuman nomor ${i}` });
      await new Promise((r) => setTimeout(r, 3)); // urutan waktu berbeda
    }
    const off = (
      await create({ title: 'Tidak aktif', body: 'isi tidak aktif', active: false })
    ).json();
    const items = await pending(userA);
    expect(items.map((i) => i.title)).toEqual(['Pengumuman 4', 'Pengumuman 3', 'Pengumuman 2']);
    expect(items.some((i) => i.id === off.id)).toBe(false);
    ctx.db.prepare('DELETE FROM announcements').run();
  });

  it('dihitung sekali per sesi login; berhenti setelah batas; sesi baru menghitung lagi', async () => {
    const a = (await create({ title: 'Info update', body: 'ada fitur baru', maxViews: 2 })).json();
    expect((await pending(userA))[0]).toMatchObject({ id: a.id, viewsLeft: 1 });
    await seen(userA, [a.id]);
    await seen(userA, [a.id]); // sesi yang sama: tidak dihitung dua kali
    await seen(userA, [a.id]);
    expect((await pending(userA))[0]).toMatchObject({ id: a.id, viewsLeft: 0 });
    // sesi login baru = tampilan kedua
    const again = await login(app, userAU, 1);
    await seen(again, [a.id]);
    expect(await pending(again)).toEqual([]);
    // pengguna lain tidak terpengaruh
    expect((await pending(userB)).map((i) => i.id)).toEqual([a.id]);
    ctx.db.prepare('DELETE FROM announcements').run();
  });

  it('"jangan tampilkan lagi" hanya berlaku untuk pengguna itu', async () => {
    const a = (await create({ title: 'Info penting', body: 'baca ini ya' })).json();
    expect(
      (await call(app, userB, 'POST', `/api/announcements/${a.id}/dismiss`, {})).statusCode,
    ).toBe(200);
    expect(await pending(userB)).toEqual([]);
    expect((await pending(userA)).map((i) => i.id)).toEqual([a.id]);
    expect(
      (await call(app, userB, 'POST', `/api/announcements/${crypto.randomUUID()}/dismiss`, {}))
        .statusCode,
    ).toBe(404);
    const stat = (await call(app, admin, 'GET', '/api/admin/announcements')).json().items[0];
    expect(stat.dismissedBy).toBe(0); // dismiss sebelum pernah "dilihat" tidak dihitung sebagai dilihat
    ctx.db.prepare('DELETE FROM announcements').run();
  });

  it('seen mengabaikan id asing/nonaktif dan menolak masukan salah', async () => {
    const off = (
      await create({ title: 'Tidak aktif', body: 'isi tidak aktif', active: false })
    ).json();
    expect((await seen(userA, [crypto.randomUUID(), off.id])).statusCode).toBe(200);
    expect(ctx.db.prepare('SELECT COUNT(*) c FROM announcement_views').get()).toEqual({ c: 0 });
    for (const bad of [[], ['bukan-uuid'], Array.from({ length: 4 }, () => crypto.randomUUID())])
      expect((await seen(userA, bad as string[])).statusCode).toBe(400);
    expect(
      (await call(app, null, 'POST', '/api/announcements/seen', { ids: [off.id] })).statusCode,
    ).toBe(401);
    ctx.db.prepare('DELETE FROM announcements').run();
  });

  it('nonaktifkan menyembunyikan; "tampilkan ulang" mengembalikan ke yang sudah melihat atau menutup', async () => {
    const a = (
      await create({ title: 'Info ulang', body: 'isi untuk tampil ulang', maxViews: 1 })
    ).json();
    await seen(userA, [a.id]);
    await call(app, userB, 'POST', `/api/announcements/${a.id}/dismiss`, {});
    expect(await pending(userA)).toEqual([]);
    expect(await pending(userB)).toEqual([]);
    const stat = (await call(app, admin, 'GET', '/api/admin/announcements')).json().items[0];
    expect(stat.seenBy).toBe(1);
    await call(app, admin, 'PATCH', `/api/admin/announcements/${a.id}`, { resetViews: true });
    expect((await pending(userA)).map((i) => i.id)).toEqual([a.id]);
    expect((await pending(userB)).map((i) => i.id)).toEqual([a.id]);
    await call(app, admin, 'PATCH', `/api/admin/announcements/${a.id}`, { active: false });
    expect(await pending(userA)).toEqual([]);
  });

  it('isi pengumuman dikembalikan apa adanya sebagai teks (tidak ada HTML yang dieksekusi di sisi server)', async () => {
    ctx.db.prepare('DELETE FROM announcements').run();
    const evil = '<script>alert(1)</script> **tebal**';
    await create({ title: 'Uji teks', body: evil });
    expect((await pending(userA))[0]!.body).toBe(evil);
  });
});
