import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computeMetrics,
  diskTotals,
  netTotals,
  parseSample,
  RANGES,
} from '../src/modules/monitoring/metrics.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

/** Keluaran SAMPLE_SCRIPT tiruan dengan penghitung yang bisa diatur. */
function sampleText(o: {
  t: number;
  idle: number;
  busy: number;
  rx: number;
  tx: number;
  rd?: number;
  wr?: number;
  ios?: number;
}): string {
  return `t=${o.t}
load=0.50 0.30 0.10
##stat
cpu  ${o.busy} 0 0 ${o.idle} 0 0 0 0 0 0
##mem
MemTotal:       1000000 kB
MemFree:         400000 kB
MemAvailable:    600000 kB
Buffers:          10000 kB
Cached:          100000 kB
SwapTotal:       200000 kB
SwapFree:        150000 kB
##net
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999 10 0 0 0 0 0 0 99999 10 0 0 0 0 0 0
  ens18: ${o.rx} 10 0 0 0 0 0 0 ${o.tx} 10 0 0 0 0 0 0
 docker0: 777777 10 0 0 0 0 0 0 777777 10 0 0 0 0 0 0
##dio
   8       0 sda 100 0 ${(o.rd ?? 0) / 512} 0 50 0 ${(o.wr ?? 0) / 512} 0 0 0 0 0 0 0 0 0 0
   8       1 sda1 999 0 99999 0 999 0 99999 0 0 0 0 0 0 0 0 0 0
 259       0 nvme0n1 ${o.ios ?? 0} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
##disk
Filesystem     1-blocks      Used Available Capacity Mounted on
/dev/sda1   100000000000 25000000000 75000000000      25% /
`;
}

describe('parse dan hitung metrik', () => {
  it('netTotals mengabaikan loopback dan antarmuka virtual', () => {
    const r = parseSample(sampleText({ t: 1000, idle: 900, busy: 100, rx: 5000, tx: 3000 }))!;
    expect(r.netRx).toBe(5000);
    expect(r.netTx).toBe(3000);
    expect(netTotals([' lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0']).rx).toBe(0);
  });

  it('diskTotals hanya menghitung disk utuh (partisi tidak dobel)', () => {
    const r = parseSample(
      sampleText({ t: 1, idle: 1, busy: 1, rx: 0, tx: 0, rd: 512000, wr: 1024000 }),
    )!;
    expect(r.diskRead).toBe(512000);
    expect(r.diskWrite).toBe(1024000);
    expect(diskTotals([])).toEqual({ read: 0, write: 0, ios: 0 });
  });

  it('memuat RAM, swap, load, dan disk root', () => {
    const r = parseSample(sampleText({ t: 10, idle: 1, busy: 1, rx: 0, tx: 0 }))!;
    expect(r.load).toEqual([0.5, 0.3, 0.1]);
    expect(r.memUsed).toBe(400000 * 1024);
    expect(r.swapUsed).toBe(50000 * 1024);
    expect(r.diskPercent).toBe(25);
  });

  it('computeMetrics: laju dari selisih, null pada sampel pertama atau penghitung mundur', () => {
    const a = parseSample(
      sampleText({ t: 1000, idle: 900, busy: 100, rx: 1000, tx: 500, ios: 0 }),
    )!;
    const b = parseSample(
      sampleText({ t: 1060, idle: 1500, busy: 400, rx: 7000, tx: 2300, rd: 60 * 4096, ios: 600 }),
    )!;
    const first = computeMetrics(null, a, 1_000_000);
    expect(first).toMatchObject({ cpu: null, netRx: null, netTx: null, diskRead: null });
    expect(first.mem).toBe(40);
    expect(first.swap).toBe(25);
    const m = computeMetrics(a, b, 1_060_000);
    expect(m.netRx).toBe(100); // 6000 byte / 60 s
    expect(m.netTx).toBe(30);
    expect(m.diskRead).toBe(4096);
    expect(m.iops).toBe(10);
    // delta total = 900 (300 sibuk + 600 diam) -> 33,3% terpakai
    expect(m.cpu).toBeCloseTo(33.3, 1);
    // penghitung mereset (VM restart): laju null, bukan angka negatif
    const reset = computeMetrics(b, a, 1_120_000);
    expect(reset.netRx).toBeNull();
    // selang waktu mustahil (jam mundur)
    expect(computeMetrics(b, { ...a, t: b.t - 5 }, 1)).toMatchObject({ netRx: null, cpu: null });
  });

  it('parseSample menolak keluaran rusak', () => {
    expect(parseSample('')).toBeNull();
    expect(parseSample('t=abc\n##stat\n')).toBeNull();
  });
});

const dyn = { t: 1_700_000_000, idle: 1000, busy: 100, rx: 0, tx: 0 };
let outputs: string[] = [];
const fake = await startFakeSsh({
  execOut: (_c, stdin) => (stdin.includes('##stat') && outputs.length ? outputs.shift()! : ''),
});
const built = await makeApp(false, { METRICS_INTERVAL_SEC: '0', METRICS_RETENTION_DAYS: '5' });
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'vm-metrik',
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

const vmRow = () => ctx.db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId) as never;
const rows = () =>
  ctx.db.prepare('SELECT * FROM metric_samples WHERE vm_id = ? ORDER BY ts').all(vmId) as Record<
    string,
    number | null
  >[];

describe('sampler', () => {
  it('menyimpan satu baris per sampel; laju baru ada mulai sampel kedua', async () => {
    const T0 = Date.now() - 10 * 60_000;
    outputs = [
      sampleText({ ...dyn, t: dyn.t }),
      sampleText({ ...dyn, t: dyn.t + 60, idle: 1500, busy: 400, rx: 6000, tx: 3000 }),
    ];
    expect(await ctx.sampler.sampleOne(vmRow(), T0)).toBe(true);
    expect(await ctx.sampler.sampleOne(vmRow(), T0 + 60_000)).toBe(true);
    const r = rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ cpu: null, net_rx: null, mem: 40 });
    expect(r[1]!.net_rx).toBe(100);
    expect(r[1]!.cpu).toBeCloseTo(37.5, 1);
  });

  it('keluaran rusak atau kosong tidak menyimpan apa pun', async () => {
    const before = rows().length;
    outputs = [];
    expect(await ctx.sampler.sampleOne(vmRow())).toBe(false);
    outputs = ['sampah'];
    expect(await ctx.sampler.sampleOne(vmRow())).toBe(false);
    expect(rows()).toHaveLength(before);
  });

  it('sampleAll melewati VM offline dan VM tanpa modul monitoring', async () => {
    outputs = [sampleText({ ...dyn, t: dyn.t + 120 })];
    ctx.db.prepare("UPDATE vms SET status = 'offline' WHERE id = ?").run(vmId);
    await ctx.sampler.sampleAll();
    expect(outputs).toHaveLength(1); // tidak ada yang mengambil keluaran
    ctx.db.prepare("UPDATE vms SET status = 'online' WHERE id = ?").run(vmId);
    ctx.db
      .prepare(
        "UPDATE vms SET modules_enabled = json_set(modules_enabled, '$.monitoring', json('false')) WHERE id = ?",
      )
      .run(vmId);
    await ctx.sampler.sampleAll();
    expect(outputs).toHaveLength(1);
    ctx.db
      .prepare(
        "UPDATE vms SET modules_enabled = json_set(modules_enabled, '$.monitoring', json('true')) WHERE id = ?",
      )
      .run(vmId);
  });

  it('prune menghapus yang lebih tua dari retensi (5 hari) dan menyisakan sisanya', () => {
    const now = Date.now();
    const ins = ctx.db.prepare('INSERT INTO metric_samples (vm_id, ts, cpu) VALUES (?, ?, 1)');
    ins.run(vmId, now - 6 * 24 * 3_600_000);
    ins.run(vmId, now - 5 * 24 * 3_600_000 - 1000);
    ins.run(vmId, now - 4 * 24 * 3_600_000);
    const removed = ctx.sampler.prune(now);
    expect(removed).toBe(2);
    expect(rows().some((r) => (r.ts as number) < now - 5 * 24 * 3_600_000)).toBe(false);
    expect(rows().some((r) => r.ts === now - 4 * 24 * 3_600_000)).toBe(true);
  });
});

describe('API riwayat', () => {
  it('otorisasi: tanpa login 401, client lain 404', async () => {
    const u = `/api/vms/${vmId}/monitoring/history?range=1h`;
    expect((await call(app, null, 'GET', u)).statusCode).toBe(401);
    expect((await call(app, other, 'GET', u)).statusCode).toBe(404);
  });

  it('rentang tidak valid ditolak; rentang valid mengembalikan titik terurut dan info retensi', async () => {
    expect(
      (await call(app, owner, 'GET', `/api/vms/${vmId}/monitoring/history?range=99d`)).statusCode,
    ).toBe(400);
    for (const range of Object.keys(RANGES)) {
      const r = await call(app, owner, 'GET', `/api/vms/${vmId}/monitoring/history?range=${range}`);
      expect(r.statusCode, range).toBe(200);
      const j = r.json();
      expect(j.retentionDays).toBe(5);
      expect(j.bucketSec).toBeGreaterThanOrEqual(60);
      const ts = (j.points as { ts: number }[]).map((p) => p.ts);
      expect([...ts].sort((a, b) => a - b)).toEqual(ts);
    }
  });

  it('data rentang 24 jam dirata-ratakan per bucket 5 menit', async () => {
    ctx.db.prepare('DELETE FROM metric_samples WHERE vm_id = ?').run(vmId);
    const base = Math.floor(Date.now() / 300_000) * 300_000 - 600_000; // awal bucket 5 menit di masa lalu
    const ins = ctx.db.prepare(
      'INSERT INTO metric_samples (vm_id, ts, cpu, mem) VALUES (?, ?, ?, ?)',
    );
    ins.run(vmId, base, 10, 50);
    ins.run(vmId, base + 60_000, 30, 50);
    ins.run(vmId, base + 300_000, 70, 60);
    const j = (
      await call(app, owner, 'GET', `/api/vms/${vmId}/monitoring/history?range=24h`)
    ).json();
    expect(j.points).toHaveLength(2);
    expect(j.points[0]).toMatchObject({ ts: base, cpu: 20, mem: 50 });
    expect(j.points[1]).toMatchObject({ ts: base + 300_000, cpu: 70, mem: 60 });
  });

  it('data VM lain tidak ikut tampil', async () => {
    const other2 = (
      await call(app, admin, 'POST', '/api/vms', {
        name: 'vm-lain',
        host: '127.0.0.1',
        sshPort: fake.port,
        sshUser: 'root',
      })
    ).json().id as string;
    const j = (
      await call(app, admin, 'GET', `/api/vms/${other2}/monitoring/history?range=5d`)
    ).json();
    expect(j.points).toEqual([]);
  });
});
