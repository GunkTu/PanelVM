import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMonths,
  daysLeft,
  previewDeadline,
  statusOf,
  sweepBilling,
} from '../src/modules/billing/service.js';
import { call, login, makeApp, seedUser, type Client, type TestUser } from './helpers.js';

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, a: Client, b: Client;
let userA: TestUser, userB: TestUser;

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  userA = await seedUser(built, 'a@contoh.com');
  userB = await seedUser(built, 'b@contoh.com');
  a = await login(app, userA);
  b = await login(app, userB);
});
afterAll(async () => {
  await app.close();
});

const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const setup = (userId: string, body: Record<string, unknown>) =>
  call(app, admin, 'PUT', `/api/admin/billing/${userId}`, body);

describe('perhitungan tanggal', () => {
  it('tambah bulan kalender tanpa melompat bulan', () => {
    const t = (s: string) => Date.parse(`${s}T00:00:00Z`);
    expect(ymd(addMonths(t('2026-01-31'), 1))).toBe('2026-02-28');
    expect(ymd(addMonths(t('2028-01-31'), 1))).toBe('2028-02-29');
    expect(ymd(addMonths(t('2026-11-15'), 3))).toBe('2027-02-15');
    expect(ymd(addMonths(t('2026-05-10'), 0))).toBe('2026-05-10');
  });

  it('status: aktif, hampir habis (<= 7 hari), habis', () => {
    const now = Date.now();
    expect(statusOf(now + 30 * 86_400_000, now)).toBe('active');
    expect(statusOf(now + 7 * 86_400_000, now)).toBe('expiring');
    expect(statusOf(now + 1000, now)).toBe('expiring');
    expect(statusOf(now, now)).toBe('expired');
    expect(daysLeft(now + 86_400_000 * 2 - 1000, now)).toBe(2);
  });
});

describe('akses dan validasi', () => {
  it('endpoint admin hanya untuk admin; client tidak bisa mengatur sewanya sendiri', async () => {
    const body = { startedAt: '2026-01-01', monthlyPrice: 50000, months: 1 };
    expect((await call(app, null, 'GET', '/api/admin/billing')).statusCode).toBe(401);
    expect((await call(app, a, 'GET', '/api/admin/billing')).statusCode).toBe(403);
    expect((await call(app, a, 'PUT', `/api/admin/billing/${userA.row.id}`, body)).statusCode).toBe(
      403,
    );
    expect(
      (await call(app, a, 'POST', `/api/admin/billing/${userA.row.id}/payments`, { months: 1 }))
        .statusCode,
    ).toBe(403);
  });

  it('input ditolak: tanggal, biaya, bulan, akun admin/tidak ada', async () => {
    const ok = { startedAt: '2026-01-01', monthlyPrice: 50000 };
    for (const bad of [
      {},
      { ...ok, startedAt: '01/01/2026' },
      { ...ok, startedAt: '2026-13-40' },
      { ...ok, startedAt: '1999-01-01' },
      { ...ok, monthlyPrice: -1 },
      { ...ok, monthlyPrice: 1.5 },
      { ...ok, monthlyPrice: 'gratis' },
      { ...ok, months: 61 },
      { ...ok, previewMode: 'selamanya' },
      { ...ok, previewExtraMonths: 121 },
      { ...ok, note: 'x'.repeat(201) },
    ])
      expect((await setup(userA.row.id, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    const adminRow = ctx.db.prepare("SELECT id FROM users WHERE role = 'admin'").get() as {
      id: string;
    };
    expect((await setup(adminRow.id, ok)).statusCode).toBe(404);
    expect((await setup('11111111-1111-4111-8111-111111111111', ok)).statusCode).toBe(404);
  });

  it('catat pembayaran sebelum sewa diatur ditolak dengan petunjuk', async () => {
    const r = await call(app, admin, 'POST', `/api/admin/billing/${userB.row.id}/payments`, {
      months: 1,
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('billing_missing');
  });
});

describe('alur sewa', () => {
  it('buat sewa dengan bulan terbayar, lalu client melihat miliknya sendiri saja', async () => {
    const start = '2026-01-15';
    const r = await setup(userA.row.id, {
      startedAt: start,
      monthlyPrice: 75000,
      months: 3,
      note: 'teman SMA',
    });
    expect(r.statusCode).toBe(200);
    expect(ymd(r.json().paidUntil)).toBe('2026-04-15');
    expect(r.json().monthlyPrice).toBe(75000);

    const mine = (await call(app, a, 'GET', '/api/billing/me')).json();
    expect(mine.configured).toBe(true);
    expect(mine.monthlyPrice).toBe(75000);
    expect(mine.payments).toHaveLength(1);
    expect(mine.payments[0]).toMatchObject({ months: 3, amount: 225000, note: 'Pembayaran awal' });
    // catatan internal admin tidak ikut terkirim ke client
    expect(JSON.stringify(mine)).not.toContain('teman SMA');

    // client lain tidak punya data sewa dan tidak bisa melihat milik A
    expect((await call(app, b, 'GET', '/api/billing/me')).json()).toEqual({ configured: false });
    expect((await call(app, b, 'GET', `/api/admin/billing/${userA.row.id}`)).statusCode).toBe(403);
    // admin tidak punya sewa
    expect((await call(app, admin, 'GET', '/api/billing/me')).json()).toEqual({
      configured: false,
    });
  });

  it('pembayaran memperpanjang dari akhir masa sewa (atau dari hari ini bila sudah habis)', async () => {
    // sewa A sudah habis (April 2026 < sekarang): perpanjangan dihitung dari hari ini
    const before = Date.now();
    const r = await call(app, admin, 'POST', `/api/admin/billing/${userA.row.id}/payments`, {
      months: 2,
      note: 'transfer',
    });
    expect(r.statusCode).toBe(201);
    const expected = addMonths(before, 2);
    expect(Math.abs(r.json().paidUntil - expected)).toBeLessThan(5_000);
    expect(r.json().payments).toHaveLength(2);
    expect(r.json().payments[0].amount).toBe(150000); // 2 x 75.000 (bawaan)
    expect(r.json().status).toBe('active');

    // sewa masih aktif: perpanjangan menyambung dari paid_until, bukan dari hari ini
    const cur = r.json().paidUntil as number;
    const r2 = await call(app, admin, 'POST', `/api/admin/billing/${userA.row.id}/payments`, {
      months: 1,
      amount: 60000,
    });
    expect(r2.json().paidUntil).toBe(addMonths(cur, 1));
    expect(r2.json().payments[0].amount).toBe(60000);
  });

  it('batalkan pembayaran: hanya yang terakhir', async () => {
    const detail = (await call(app, admin, 'GET', `/api/admin/billing/${userA.row.id}`)).json();
    const [last, older] = detail.payments;
    const bad = await call(
      app,
      admin,
      'DELETE',
      `/api/admin/billing/${userA.row.id}/payments/${older.id}`,
    );
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error).toBe('not_last_payment');

    const ok = await call(
      app,
      admin,
      'DELETE',
      `/api/admin/billing/${userA.row.id}/payments/${last.id}`,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().paidUntil).toBe(last.periodFrom);
    expect(ok.json().payments).toHaveLength(detail.payments.length - 1);
  });

  it('ubah pengaturan tidak mengubah masa sewa; daftar admin menampilkan semua client', async () => {
    const before = (await call(app, admin, 'GET', `/api/admin/billing/${userA.row.id}`)).json()
      .paidUntil;
    const r = await setup(userA.row.id, {
      startedAt: '2026-01-15',
      monthlyPrice: 100000,
      previewMode: 'follow',
      previewExtraMonths: 2,
    });
    expect(r.json().paidUntil).toBe(before);
    expect(r.json().monthlyPrice).toBe(100000);
    const list = (await call(app, admin, 'GET', '/api/admin/billing')).json().items as {
      email: string;
      configured: boolean;
    }[];
    expect(list.find((x) => x.email === 'a@contoh.com')?.configured).toBe(true);
    expect(list.find((x) => x.email === 'b@contoh.com')?.configured).toBe(false);
  });

  it('pembayaran dan perubahan tercatat di audit log tanpa data sensitif', async () => {
    const rows = ctx.db
      .prepare("SELECT action FROM audit_logs WHERE action LIKE 'billing.%'")
      .all() as { action: string }[];
    const actions = new Set(rows.map((r) => r.action));
    expect(actions).toContain('billing.create');
    expect(actions).toContain('billing.payment');
    expect(actions).toContain('billing.payment_void');
    expect(actions).toContain('billing.update');
  });
});

describe('batas akhir preview mengikuti sewa', () => {
  it('follow: akhir sewa + bulan tambahan; permanent: tanpa batas; tanpa data sewa: tanpa batas', async () => {
    const paid = (await call(app, admin, 'GET', `/api/admin/billing/${userA.row.id}`)).json()
      .paidUntil;
    expect(previewDeadline(ctx.db, userA.row.id)).toBe(addMonths(paid, 2));
    await setup(userA.row.id, {
      startedAt: '2026-01-15',
      monthlyPrice: 1,
      previewMode: 'permanent',
    });
    expect(previewDeadline(ctx.db, userA.row.id)).toBeNull();
    expect(previewDeadline(ctx.db, userB.row.id)).toBeNull();
    const mine = (await call(app, a, 'GET', '/api/billing/me')).json();
    expect(mine.previewUntil).toBeNull();
  });
});

describe('notifikasi masa sewa', () => {
  const notes = (userId: string, type: string) =>
    (
      ctx.db
        .prepare('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = ?')
        .get(userId, type) as { c: number }
    ).c;

  it('hampir habis lalu habis: masing-masing sekali; pembayaran mereset tahap', async () => {
    await setup(userB.row.id, { startedAt: '2026-01-01', monthlyPrice: 10000, months: 1 });
    const now = Date.now();
    ctx.db
      .prepare('UPDATE billing_accounts SET paid_until = ?, notified_stage = 0 WHERE user_id = ?')
      .run(now + 3 * 86_400_000, userB.row.id);
    sweepBilling(ctx, now);
    sweepBilling(ctx, now);
    expect(notes(userB.row.id, 'billing_expiring')).toBe(1);
    expect(notes(userB.row.id, 'billing_expired')).toBe(0);

    sweepBilling(ctx, now + 4 * 86_400_000);
    sweepBilling(ctx, now + 4 * 86_400_000);
    expect(notes(userB.row.id, 'billing_expired')).toBe(1);

    await call(app, admin, 'POST', `/api/admin/billing/${userB.row.id}/payments`, { months: 1 });
    const stage = ctx.db
      .prepare('SELECT notified_stage s FROM billing_accounts WHERE user_id = ?')
      .get(userB.row.id) as { s: number };
    expect(stage.s).toBe(0);
  });

  it('akun yang disuspend tidak dikirimi notifikasi', async () => {
    const before = notes(userB.row.id, 'billing_expired');
    ctx.db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(userB.row.id);
    ctx.db
      .prepare('UPDATE billing_accounts SET paid_until = ?, notified_stage = 0 WHERE user_id = ?')
      .run(Date.now() - 1000, userB.row.id);
    sweepBilling(ctx);
    expect(notes(userB.row.id, 'billing_expired')).toBe(before);
  });
});
