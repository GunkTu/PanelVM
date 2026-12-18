import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMonths,
  addPeriod,
  daysLeft,
  durationText,
  previewDeadline,
  statusOf,
  sweepBilling,
} from '../src/modules/billing/service.js';
import { call, login, makeApp, ORIGIN, seedUser, type Client, type TestUser } from './helpers.js';

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, a: Client, b: Client;
let userA: TestUser, userB: TestUser;
let vmA = '',
  vmA2 = '',
  vmB = '';

const DAY = 86_400_000;
const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const period = (vmId: string, body: Record<string, unknown>, as: Client | null = admin) =>
  call(app, as, 'POST', `/api/admin/billing/vms/${vmId}/periods`, body);
const detail = async (vmId: string) =>
  (await call(app, admin, 'GET', `/api/admin/billing/vms/${vmId}`)).json();
const profileId = async (name: string) => {
  const list = (await call(app, admin, 'GET', '/api/admin/billing/profiles')).json().items as {
    id: number;
    name: string;
  }[];
  return list.find((p) => p.name === name)!.id;
};

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  userA = await seedUser(built, 'a@contoh.com');
  userB = await seedUser(built, 'b@contoh.com');
  a = await login(app, userA);
  b = await login(app, userB);
  const mk = async (name: string, owner: TestUser) => {
    const r = await call(app, admin, 'POST', '/api/vms', {
      name,
      host: '127.0.0.1',
      sshPort: 22,
      sshUser: 'tester',
    });
    expect(r.statusCode).toBe(201);
    const id = r.json().id as string;
    await call(app, admin, 'PUT', `/api/vms/${id}/assignment`, { userId: owner.row.id });
    return id;
  };
  vmA = await mk('vm-a', userA);
  vmA2 = await mk('vm-a2', userA);
  vmB = await mk('vm-b', userB);
});
afterAll(async () => {
  await app.close();
});

describe('perhitungan tanggal', () => {
  it('tambah bulan kalender tanpa melompat bulan; hari ditambahkan sesudahnya', () => {
    const t = (s: string) => Date.parse(`${s}T00:00:00Z`);
    expect(ymd(addMonths(t('2026-01-31'), 1))).toBe('2026-02-28');
    expect(ymd(addMonths(t('2028-01-31'), 1))).toBe('2028-02-29');
    expect(ymd(addMonths(t('2026-05-10'), 0))).toBe('2026-05-10');
    expect(ymd(addPeriod(t('2026-01-31'), 1, 3))).toBe('2026-03-03');
    expect(ymd(addPeriod(t('2026-05-10'), 0, 7))).toBe('2026-05-17');
    expect(durationText(0, 7)).toBe('7 hari');
    expect(durationText(2, 0)).toBe('2 bulan');
    expect(durationText(1, 15)).toBe('1 bulan 15 hari');
  });

  it('status: aktif, hampir habis (<= 7 hari), habis', () => {
    const now = Date.now();
    expect(statusOf(now + 30 * DAY, now)).toBe('active');
    expect(statusOf(now + 7 * DAY, now)).toBe('expiring');
    expect(statusOf(now, now)).toBe('expired');
    expect(daysLeft(now + DAY * 2 - 1000, now)).toBe(2);
  });
});

describe('profil paket', () => {
  it('bawaan TRIAL, 1 BULAN, 2 BULAN; admin bisa menambah, mengubah, menghapus', async () => {
    const list = (await call(app, admin, 'GET', '/api/admin/billing/profiles')).json().items;
    expect(list.map((p: { name: string }) => p.name)).toEqual(['TRIAL', '1 BULAN', '2 BULAN']);
    expect(list[0]).toMatchObject({ months: 0, days: 7, duration: '7 hari' });

    const c = await call(app, admin, 'POST', '/api/admin/billing/profiles', {
      name: '3 BULAN',
      months: 3,
      days: 0,
      price: 120000,
    });
    expect(c.statusCode).toBe(201);
    const id = c.json().id as number;
    expect(
      (
        await call(app, admin, 'POST', '/api/admin/billing/profiles', {
          name: '3 bulan',
          months: 3,
          days: 0,
          price: 1,
        })
      ).json().error,
    ).toBe('profile_exists');
    expect(
      (
        await call(app, admin, 'PUT', `/api/admin/billing/profiles/${id}`, {
          name: '3 BULAN',
          months: 3,
          days: 0,
          price: 100000,
        })
      ).statusCode,
    ).toBe(200);
    expect((await call(app, admin, 'DELETE', `/api/admin/billing/profiles/${id}`)).statusCode).toBe(
      200,
    );
    expect((await call(app, admin, 'DELETE', `/api/admin/billing/profiles/${id}`)).statusCode).toBe(
      404,
    );
  });

  it('input ditolak: tanpa lama, nama aneh, harga negatif; client tidak boleh mengelola', async () => {
    for (const bad of [
      { name: 'X', months: 0, days: 0, price: 0 },
      { name: '', months: 1, days: 0, price: 0 },
      { name: '<b>', months: 1, days: 0, price: 0 },
      { name: 'X', months: 61, days: 0, price: 0 },
      { name: 'X', months: 1, days: 0, price: -1 },
    ])
      expect(
        (await call(app, admin, 'POST', '/api/admin/billing/profiles', bad)).statusCode,
        JSON.stringify(bad),
      ).toBe(400);
    expect((await call(app, a, 'GET', '/api/admin/billing/profiles')).statusCode).toBe(403);
    expect(
      (
        await call(app, a, 'POST', '/api/admin/billing/profiles', {
          name: 'GRATIS',
          months: 1,
          days: 0,
          price: 0,
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('akses dan validasi', () => {
  it('endpoint admin hanya untuk admin; client tidak bisa mengatur sewanya sendiri', async () => {
    expect((await call(app, null, 'GET', '/api/admin/billing')).statusCode).toBe(401);
    expect((await call(app, a, 'GET', '/api/admin/billing')).statusCode).toBe(403);
    expect((await period(vmA, { months: 12 }, a)).statusCode).toBe(403);
    expect((await call(app, a, 'GET', `/api/admin/billing/vms/${vmA}`)).statusCode).toBe(403);
    expect(
      (
        await call(app, a, 'PUT', `/api/admin/billing/vms/${vmA}`, {
          startedAt: '2026-01-01',
          monthlyPrice: 0,
          previewMode: 'follow',
          previewExtraMonths: 0,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('input ditolak: lama kosong, di luar batas, VM tidak ada, paket tidak ada', async () => {
    for (const bad of [
      {},
      { months: 0, days: 0 },
      { months: 61 },
      { days: 400 },
      { months: 1, amount: -5 },
      { months: 1, previewMode: 'selamanya' },
      { months: 1, note: 'x'.repeat(201) },
    ])
      expect((await period(vmA, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect((await period('11111111-1111-4111-8111-111111111111', { months: 1 })).statusCode).toBe(
      404,
    );
    expect((await period(vmA, { profileId: 99999 })).statusCode).toBe(404);
  });

  it('ubah pengaturan sebelum ada sewa ditolak dengan petunjuk', async () => {
    const r = await call(app, admin, 'PUT', `/api/admin/billing/vms/${vmB}`, {
      startedAt: '2026-01-01',
      monthlyPrice: 0,
      previewMode: 'follow',
      previewExtraMonths: 0,
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('billing_missing');
  });
});

describe('alur sewa per VM', () => {
  it('TRIAL 7 hari untuk vm-a, 1 BULAN untuk vm-a2: masing-masing berdiri sendiri', async () => {
    const t0 = Date.now();
    const r = await period(vmA, { profileId: await profileId('TRIAL'), note: 'coba dulu' });
    expect(r.statusCode).toBe(201);
    expect(r.json().planLabel).toBe('TRIAL');
    expect(Math.abs(r.json().paidUntil - (t0 + 7 * DAY))).toBeLessThan(5_000);
    expect(r.json().payments[0]).toMatchObject({ label: 'TRIAL', duration: '7 hari', amount: 0 });

    const r2 = await period(vmA2, {
      profileId: await profileId('1 BULAN'),
      amount: 75000,
      monthlyPrice: 75000,
    });
    expect(Math.abs(r2.json().paidUntil - addMonths(t0, 1))).toBeLessThan(5_000);
    expect(r2.json().monthlyPrice).toBe(75000);
    expect(r2.json().payments[0].amount).toBe(75000);

    // dua VM, dua masa sewa berbeda
    expect((await detail(vmA)).paidUntil).not.toBe((await detail(vmA2)).paidUntil);
  });

  it('client melihat sewa VM miliknya saja (tanpa catatan internal); client lain tidak melihatnya', async () => {
    await call(app, admin, 'PUT', `/api/admin/billing/vms/${vmA}`, {
      startedAt: '2026-01-15',
      monthlyPrice: 0,
      previewMode: 'follow',
      previewExtraMonths: 0,
      note: 'catatan rahasia admin',
    });
    const mine = (await call(app, a, 'GET', '/api/billing/me')).json().items as {
      vmId: string;
      vmName: string;
      configured: boolean;
    }[];
    expect(mine.map((x) => x.vmName).sort()).toEqual(['vm-a', 'vm-a2']);
    expect(mine.every((x) => x.configured)).toBe(true);
    expect(JSON.stringify(mine)).not.toContain('rahasia');

    const theirs = (await call(app, b, 'GET', '/api/billing/me')).json().items;
    expect(theirs).toEqual([{ vmId: vmB, vmName: 'vm-b', configured: false }]);
    expect((await call(app, admin, 'GET', '/api/billing/me')).json()).toEqual({ items: [] });
  });

  it('paket kustom (bulan + hari) memperpanjang dari akhir masa sewa saat ini', async () => {
    const cur = (await detail(vmA)).paidUntil as number;
    const r = await period(vmA, { months: 1, days: 15, amount: 90000 });
    expect(r.json().planLabel).toBe('Kustom');
    expect(r.json().paidUntil).toBe(addPeriod(cur, 1, 15));
    expect(r.json().payments[0]).toMatchObject({ duration: '1 bulan 15 hari', amount: 90000 });
  });

  it('bila sudah habis, perpanjangan dihitung dari hari ini', async () => {
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?')
      .run(Date.now() - 5 * DAY, vmA);
    const before = Date.now();
    const r = await period(vmA, { months: 2 });
    expect(Math.abs(r.json().paidUntil - addMonths(before, 2))).toBeLessThan(5_000);
    expect(r.json().status).toBe('active');
  });

  it('batalkan pembayaran: hanya yang terakhir', async () => {
    const d = await detail(vmA);
    const [last, older] = d.payments;
    const bad = await call(
      app,
      admin,
      'DELETE',
      `/api/admin/billing/vms/${vmA}/payments/${older.id}`,
    );
    expect(bad.json().error).toBe('not_last_payment');
    // pembayaran VM lain tidak bisa dibatalkan lewat VM ini
    const other = (await detail(vmA2)).payments[0];
    expect(
      (await call(app, admin, 'DELETE', `/api/admin/billing/vms/${vmA}/payments/${other.id}`))
        .statusCode,
    ).toBe(409);
    const ok = await call(
      app,
      admin,
      'DELETE',
      `/api/admin/billing/vms/${vmA}/payments/${last.id}`,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().paidUntil).toBe(last.periodFrom);
  });

  it('ubah pengaturan tidak mengubah masa sewa; daftar admin menampilkan semua VM beserta pemiliknya', async () => {
    const before = (await detail(vmA)).paidUntil;
    const r = await call(app, admin, 'PUT', `/api/admin/billing/vms/${vmA}`, {
      startedAt: '2026-01-15',
      monthlyPrice: 100000,
      previewMode: 'follow',
      previewExtraMonths: 2,
      note: 'x',
    });
    expect(r.json().paidUntil).toBe(before);
    const list = (await call(app, admin, 'GET', '/api/admin/billing')).json().items as {
      vmName: string;
      ownerEmail: string;
      configured: boolean;
    }[];
    expect(list.find((x) => x.vmName === 'vm-a')).toMatchObject({
      ownerEmail: 'a@contoh.com',
      configured: true,
    });
    expect(list.find((x) => x.vmName === 'vm-b')?.configured).toBe(false);
    // VM tanpa sewa tetap membawa vmId yang benar (dipakai tombol Terapkan paket)
    expect((list.find((x) => x.vmName === 'vm-b') as { vmId?: string }).vmId).toBe(vmB);
    for (const x of list as unknown as { vmId: string }[])
      expect(x.vmId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('tercatat di audit log', async () => {
    const actions = new Set(
      (
        ctx.db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'billing.%'").all() as {
          action: string;
        }[]
      ).map((r) => r.action),
    );
    for (const x of [
      'billing.period',
      'billing.payment_void',
      'billing.update',
      'billing.profile_create',
    ])
      expect(actions, x).toContain(x);
  });
});

describe('batas akhir preview mengikuti sewa VM', () => {
  it('follow: akhir sewa + bulan tambahan; permanent atau tanpa sewa: tanpa batas', async () => {
    const paid = (await detail(vmA)).paidUntil;
    expect(previewDeadline(ctx.db, vmA)).toBe(addMonths(paid, 2));
    await call(app, admin, 'PUT', `/api/admin/billing/vms/${vmA}`, {
      startedAt: '2026-01-15',
      monthlyPrice: 1,
      previewMode: 'permanent',
      previewExtraMonths: 0,
    });
    expect(previewDeadline(ctx.db, vmA)).toBeNull();
    expect(previewDeadline(ctx.db, vmB)).toBeNull();
  });
});

describe('sewa habis: terminal diblokir dan sesi diputus', () => {
  const terminalReq = (c: Client, vmId: string) =>
    app.inject({
      method: 'GET',
      url: `/api/vms/${vmId}/terminal`,
      headers: { origin: ORIGIN, cookie: c.cookie },
    });
  const handle = (vmId: string, userId: string, isAdmin: boolean, log: string[]) => {
    const id = `t-${Math.random()}`;
    ctx.terminals.add({
      id,
      userId,
      vmId,
      authSessionId: 's',
      isAdmin,
      close: (r) => {
        log.push(`${isAdmin ? 'admin' : 'client'}:${r}`);
        ctx.terminals.remove(id);
      },
    });
  };

  it('client ditolak membuka terminal VM yang sewanya habis; VM lain miliknya tidak terpengaruh', async () => {
    await call(app, admin, 'PUT', `/api/admin/billing/vms/${vmA}`, {
      startedAt: '2026-01-15',
      monthlyPrice: 1,
      previewMode: 'follow',
      previewExtraMonths: 0,
    });
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ? WHERE vm_id = ?')
      .run(Date.now() - 1000, vmA);
    const res = await terminalReq(a, vmA);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('rental_expired');
    expect(res.json().message).toContain('vm-a');
    // vm-a2 masih aktif: lolos guard sewa (gagal di tahap lain karena bukan upgrade WebSocket, bukan 403 rental)
    const ok = await terminalReq(a, vmA2);
    expect(ok.body).not.toContain('rental_expired');
  });

  it('negatif: client lain mendapat 404 (bukan info sewa); admin tidak diblokir sewa', async () => {
    expect((await terminalReq(b, vmA)).statusCode).toBe(404);
    const adm = await terminalReq(admin, vmA);
    expect(adm.body).not.toContain('rental_expired');
  });

  it('sapuan memutus terminal client di VM habis saja, tidak admin dan tidak VM lain', async () => {
    const log: string[] = [];
    handle(vmA, userA.row.id, false, log);
    handle(vmA, 'admin-id', true, log);
    handle(vmA2, userA.row.id, false, log);
    sweepBilling(ctx);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain('client:Masa sewa VM vm-a berakhir');
    expect(ctx.terminals.countForVm(vmA)).toBe(1);
    expect(ctx.terminals.countForVm(vmA2)).toBe(1);
  });

  it('memperpanjang sewa membuka kembali akses terminal', async () => {
    await period(vmA, { months: 1 });
    expect((await terminalReq(a, vmA)).body).not.toContain('rental_expired');
  });
});

describe('notifikasi masa sewa', () => {
  const notes = (userId: string, type: string) =>
    (
      ctx.db
        .prepare('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = ?')
        .get(userId, type) as { c: number }
    ).c;

  it('hampir habis lalu habis: masing-masing sekali ke pemilik VM; paket baru mereset tahap', async () => {
    await period(vmB, { months: 1 });
    const now = Date.now();
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ?, notified_stage = 0 WHERE vm_id = ?')
      .run(now + 3 * DAY, vmB);
    sweepBilling(ctx, now);
    sweepBilling(ctx, now);
    expect(notes(userB.row.id, 'billing_expiring')).toBe(1);
    expect(notes(userB.row.id, 'billing_expired')).toBe(0);

    sweepBilling(ctx, now + 4 * DAY);
    sweepBilling(ctx, now + 4 * DAY);
    expect(notes(userB.row.id, 'billing_expired')).toBe(1);

    await period(vmB, { months: 1 });
    const stage = ctx.db
      .prepare('SELECT notified_stage s FROM vm_billing WHERE vm_id = ?')
      .get(vmB) as { s: number };
    expect(stage.s).toBe(0);
  });

  it('akun yang disuspend tidak dikirimi notifikasi', async () => {
    const before = notes(userB.row.id, 'billing_expired');
    ctx.db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(userB.row.id);
    ctx.db
      .prepare('UPDATE vm_billing SET paid_until = ?, notified_stage = 0 WHERE vm_id = ?')
      .run(Date.now() - 1000, vmB);
    sweepBilling(ctx);
    expect(notes(userB.row.id, 'billing_expired')).toBe(before);
  });
});
