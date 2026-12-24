import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsFailure } from '../src/modules/awscopy/remote.js';
import { DumpGuard, pullPathProblem, validatePullPaths } from '../src/modules/awscopy/pullguard.js';
import { DEFAULT_PULL_SQL, startFakeAws, type FakeAws } from './fakeAws.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

// Nilai rahasia yang TIDAK BOLEH muncul di respons, log job, atau audit.
const DB_PASSWORD = 'r4h4s!a#x-JANGAN-BOCOR';
const ENV = `DB_CONNECTION=mysql\nDB_DATABASE=toko_db\nDB_USERNAME=toko_u\nDB_PASSWORD="${DB_PASSWORD}"\n`;
const ROOT = '/var/www/toko.contoh.com';
const SITE = 'toko-contoh-com';
const GOOD_SQL = DEFAULT_PULL_SQL;

// ---- keadaan CT tiruan yang bisa diubah per tes ----
const ct = {
  writeExit: 0,
  gzipExit: 0,
  extractExit: 0,
  importExits: [] as number[], // kode keluar impor ke-N (bawaan 0)
  importCalls: 0,
  noTools: false, // CT tanpa MySQL/MariaDB
  tarList: 'storage/app/\nstorage/app/foto.jpg\nstorage/app/b.txt\n',
  findOut: '1766000200.0000000000 8000\n',
};
const ctLog: string[] = [];
let dumpSql = GOOD_SQL;
const tarGz = gzipSync(Buffer.from('TARDATA', 'utf8'));

const isImport = (c: string) => c.includes("'--batch'") && !c.includes('--connect-timeout');

const fakeCt = await startFakeSsh({
  execExit: (c) => {
    ctLog.push(c);
    if (c.includes('umask 077 && cat')) return ct.writeExit;
    if (c.includes("'gzip' '-t'")) return ct.gzipExit;
    if (c.includes('runuser')) return ct.extractExit;
    if (isImport(c)) return ct.importExits[ct.importCalls++] ?? 0;
    return 0;
  },
  execOut: (c, stdin) => {
    if (c.includes('command -v')) return ct.noTools ? '' : 'mariadb\nmariadb-dump\n';
    if (c.includes("'find'")) return ct.findOut;
    if (c.includes("'--version'"))
      return 'mariadb  Ver 15.1 Distrib 10.11.6-MariaDB, for debian-linux-gnu (x86_64)';
    if (c.includes("'mariadb'") && /information_schema\.schemata/.test(stdin))
      return 'toko_db\t123456\nlain_db\t10\n';
    if (c.includes("'mariadb'") && /information_schema\.tables/.test(stdin))
      return 'table_name\ttable_rows\tdata_length\norders\t100\t16384\nusers\t10\t16384\n';
    if (c.includes("'mariadb'") && /UNION ALL/.test(stdin)) return 'i\tn\n0\t100\n1\t10\n';
    if (c.includes("'cat' '--'") && c.endsWith(".env'")) return ENV;
    if (c.includes("'df'"))
      return 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 1000 99000000 1% /\n';
    if (c.includes("'stat'"))
      return `${c.includes('.db.sql.gz') ? gzipSync(Buffer.from(dumpSql)).length : tarGz.length}\n`;
    if (c.includes("'tar' '-tzf'")) return ct.tarList;
    if (c.includes("'gunzip' '-c'")) return dumpSql;
    if (c.includes("'mariadb-dump'")) return '-- cadangan CT\n';
    return '';
  },
});

let awsActive: string[] = [];
let awsFail: Record<string, string> = {};
let awsNoDb = false;
let awsFault: '' | 'sha' | 'bytes' | 'notrailer' | 'dump-fail' | 'tar-fail' = '';
const aws: FakeAws = await startFakeAws({
  activeSites: () => awsActive,
  fail: () => awsFail,
  pull: {
    dumpSql: () => dumpSql,
    tarBytes: () => tarGz,
    fault: () => awsFault,
    noDb: () => awsNoDb,
  },
});

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
let siteId = '';

const cmds = () => aws.calls.map((c) => c.cmd);
const ctHas = (sub: string) => ctLog.some((c) => c.includes(sub));

async function waitJob(id: string) {
  for (let i = 0; i < 400; i++) {
    const j = (await call(app, admin, 'GET', `/api/vms/${vmId}/jobs/${id}`)).json();
    if (j.status !== 'running') return j as { status: string; log: string };
    await new Promise((r) => setTimeout(r, 25));
  }
  const j = (await call(app, admin, 'GET', `/api/vms/${vmId}/jobs/${id}`)).json();
  throw new Error(
    `job tidak selesai. Log:\n${j.log}\nAWS: ${aws.calls.map((c) => c.cmd).join(',')}\nCT: ${ctLog.map((c) => c.slice(0, 90)).join('\n    ')}`,
  );
}
const body = (extra: Record<string, unknown> = {}) => ({
  kind: 'site',
  id: siteId,
  database: 'toko_db',
  paths: ['storage/app'],
  since: null,
  freeze: true,
  confirm: 'toko.contoh.com',
  ...extra,
});
const post = (extra: Record<string, unknown> = {}) =>
  call(app, admin, 'POST', `/api/vms/${vmId}/aws-pull`, body(extra));
const pull = async (extra: Record<string, unknown> = {}) => {
  const r = await post(extra);
  expect(r.statusCode, r.body).toBe(202);
  return waitJob(r.json().id as string);
};

async function configureAws() {
  await call(app, admin, 'PUT', '/api/admin/aws', {
    host: '127.0.0.1',
    port: aws.port,
    username: 'ubuntu',
  });
  const fp = (await call(app, admin, 'POST', '/api/admin/aws/scan')).json().fingerprint as string;
  const ok = await call(app, admin, 'POST', '/api/admin/aws/approve', { fingerprint: fp });
  expect(ok.statusCode, ok.body).toBe(200);
}

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'CT Toko',
      host: '127.0.0.1',
      sshPort: fakeCt.port,
      sshUser: 'root',
    })
  ).json().id as string;
  await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: ownerU.row.id });
  const fp = (await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`)).json().fingerprint;
  await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint: fp });
  siteId = randomUUID();
  ctx.db
    .prepare(
      "INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, created_at) VALUES (?, ?, 'toko.contoh.com', 'laravel', '8.3', ?, 1)",
    )
    .run(siteId, vmId, ROOT);
  await configureAws();
});
afterAll(async () => {
  await app.close();
  await fakeCt.close();
  await aws.close();
});
beforeEach(() => {
  aws.calls.length = 0;
  aws.manifests.length = 0;
  aws.frozen.clear();
  ctLog.length = 0;
  Object.assign(ct, {
    writeExit: 0,
    gzipExit: 0,
    extractExit: 0,
    importExits: [],
    importCalls: 0,
    noTools: false,
    tarList: 'storage/app/\nstorage/app/foto.jpg\nstorage/app/b.txt\n',
    findOut: '1766000200.0000000000 8000\n',
  });
  awsNoDb = false;
  dumpSql = GOOD_SQL;
  awsActive = [SITE];
  awsFail = {};
  awsFault = '';
});

describe('unit: path dan penjaga dump', () => {
  it('path yang ditarik: aturan sama dengan kontrak', () => {
    for (const ok of ['storage/app', 'public/uploads', 'wp-content/uploads', 'a/b/c/d/e'])
      expect(pullPathProblem(ok), ok).toBeNull();
    for (const bad of [
      '../etc',
      '/etc',
      'a/../b',
      '.',
      '.env',
      '.env.production',
      'a/.git/x',
      'vendor',
      'a/vendor/b',
      'node_modules',
      'storage/logs',
      'storage/logs/x',
      'storage/framework/cache',
      'bootstrap/cache',
      'a/b/c/d/e/f',
      'spasi di nama',
      'a;rm',
      '',
    ])
      expect(pullPathProblem(bad), bad).not.toBeNull();
    expect(validatePullPaths(['storage/app/', 'storage/app'])).toEqual(['storage/app']);
    expect(() => validatePullPaths(Array.from({ length: 11 }, (_, i) => `d${i}`))).toThrow();
    expect(() => validatePullPaths(['ok', '../x'])).toThrow(/ditolak/);
  });

  const guard = async (sql: string, chunk = 7): Promise<string | null> => {
    const g = new DumpGuard();
    const buf = Buffer.from(sql, 'utf8');
    const parts: Buffer[] = [];
    for (let i = 0; i < buf.length; i += chunk) parts.push(buf.subarray(i, i + chunk));
    await pipeline(Readable.from(parts), g).catch(() => {});
    return g.violation;
  };

  it('dump satu-database biasa lolos (dipotong di batas apa pun)', async () => {
    const sql = [
      '-- MariaDB dump 10.19',
      '/*M!999999\\- enable the sandbox mode */',
      '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;',
      "/*!40103 SET TIME_ZONE='+00:00' */;",
      'DROP TABLE IF EXISTS `orders`;',
      'CREATE TABLE `orders` (',
      '  `id` int(11) NOT NULL,',
      '  `use` varchar(10) DEFAULT NULL',
      ') ENGINE=InnoDB;',
      'LOCK TABLES `orders` WRITE;',
      "INSERT INTO `orders` VALUES (1,'a');",
      'UNLOCK TABLES;',
      'DELIMITER ;;',
      '/*!50003 CREATE*/ /*!50017 DEFINER=`toko_u`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON orders FOR EACH ROW SET NEW.id = 1 */;;',
      'DELIMITER ;',
    ].join('\n');
    for (const chunk of [1, 3, 7, 50, 10_000]) expect(await guard(sql, chunk)).toBeNull();
  });

  it('pernyataan yang bukan bagian dump biasa ditolak, juga di dalam komentar versi', async () => {
    for (const sql of [
      'USE `mysql`;\n',
      'CREATE DATABASE x;\n',
      'DROP DATABASE toko_db;\n',
      "GRANT ALL ON *.* TO 'a'@'%';\n",
      "CREATE USER 'a'@'%' IDENTIFIED BY 'x';\n",
      "SET PASSWORD FOR 'root'@'localhost' = 'x';\n",
      'SET GLOBAL general_log = 1;\n',
      "SET @@GLOBAL.GTID_PURGED='x';\n",
      "/*!50000 GRANT ALL ON *.* TO 'a'@'%' */;\n",
      "SELECT 1 INTO OUTFILE '/tmp/x';\n",
      "SELECT LOAD_FILE('/etc/passwd');\n",
      'DROP TABLE IF EXISTS `mysql`.`user`;\n',
      "LOAD DATA INFILE '/etc/passwd' INTO TABLE t;\n",
      "CREATE FUNCTION f RETURNS STRING SONAME 'x.so';\n",
      'INSERT INTO t VALUES (1);\nGRANT ALL ON *.* TO a;', // baris terakhir tanpa newline
    ])
      expect(await guard(sql), sql).not.toBeNull();
  });

  it('isi data client tidak memicu penolakan palsu (baris INSERT tidak diperiksa)', async () => {
    const sql =
      "INSERT INTO `posts` VALUES (1,'cara GRANT ALL; USE mysql; DROP DATABASE x; INTO OUTFILE'),(2,'x');\n" +
      "insert into t values ('LOAD_FILE(\\'/etc/passwd\\') SONAME');\n";
    expect(await guard(sql)).toBeNull();
    // baris INSERT yang sangat panjang (melebihi batas kepala) pun dilewati utuh
    expect(
      await guard(`INSERT INTO t VALUES ('${'a; GRANT x '.repeat(5000)}');\n`, 4096),
    ).toBeNull();
  });

  it('kode galat baru dari penerima dipetakan ke pesan Indonesia yang jelas', () => {
    for (const c of ['SITUS_TIDAK_ADA', 'DB_TIDAK_ADA', 'BEKU_GAGAL', 'DUMP_GAGAL', 'TAR_GAGAL'])
      expect(awsFailure(c).message, c).toMatch(/AWS|situs|database/i);
    expect(awsFailure('BEKU_GAGAL').message).toMatch(/tetap melayani pengunjung/);
  });
});

describe('otorisasi', () => {
  it('client (termasuk pemilik VM) 403, tanpa login 401, dan tidak ada perintah ke CT/AWS', async () => {
    const base = `/api/vms/${vmId}/aws-pull`;
    const list: [string, string, unknown?][] = [
      ['GET', `${base}/plan?kind=site&id=${siteId}`],
      ['POST', base, body()],
      ['POST', base, body({ confirm: 'apa saja' })],
    ];
    for (const [m, p, b] of list) {
      expect((await call(app, null, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(401);
      for (const c of [owner, other])
        expect((await call(app, c, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(403);
    }
    expect(aws.calls).toHaveLength(0);
    expect(ctLog).toHaveLength(0);
  });

  it('situs milik VM lain tidak bisa ditarik lewat vmId lain (id situs tidak dipercaya)', async () => {
    const other2 = (
      await call(app, admin, 'POST', '/api/vms', {
        name: 'VM Lain',
        host: '127.0.0.1',
        sshPort: fakeCt.port,
        sshUser: 'root',
      })
    ).json().id as string;
    const fp = (await call(app, admin, 'POST', `/api/vms/${other2}/host-key/scan`)).json()
      .fingerprint;
    await call(app, admin, 'POST', `/api/vms/${other2}/host-key/approve`, { fingerprint: fp });
    const r = await call(app, admin, 'POST', `/api/vms/${other2}/aws-pull`, body());
    expect(r.statusCode).toBe(404);
    expect(aws.calls).toHaveLength(0);
  });
});

describe('validasi permintaan (tanpa menyentuh AWS atau CT)', () => {
  it.each([
    ['konfirmasi salah', { confirm: 'toko' }, 'pull_confirm'],
    ['konfirmasi kosong', { confirm: '' }, 'pull_confirm'],
    ['tidak ada yang dipilih', { database: null, paths: [] }, 'pull_empty'],
    ['path keluar folder', { paths: ['../etc'] }, 'pull_path'],
    ['path .env', { paths: ['.env'] }, 'pull_path'],
    ['path vendor', { paths: ['vendor'] }, 'pull_path'],
    ['path log', { paths: ['storage/logs'] }, 'pull_path'],
    ['terlalu banyak path', { paths: Array.from({ length: 11 }, (_, i) => `d${i}`) }, undefined],
    ['nama database berbahaya', { database: 'x; DROP DATABASE y' }, undefined],
  ])('%s ditolak 400', async (_n, extra, code) => {
    const r = await post(extra as Record<string, unknown>);
    expect(r.statusCode, r.body).toBe(400);
    if (code) expect(r.json().error).toBe(code);
    expect(aws.calls).toHaveLength(0);
    expect(ctLog).toHaveLength(0);
  });

  it('konfirmasi tidak peka huruf besar-kecil dan spasi di tepi', async () => {
    const r = await post({ confirm: '  TOKO.contoh.com ' });
    expect(r.statusCode, r.body).toBe(202);
    await waitJob(r.json().id);
  });
});

describe('pratinjau', () => {
  it('menunjukkan situs aktif di AWS, selisih jumlah baris, dan hanya membaca (status + tarik-info)', async () => {
    const r = await call(
      app,
      admin,
      'GET',
      `/api/vms/${vmId}/aws-pull/plan?kind=site&id=${siteId}&paths=storage/app`,
    );
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p.aws).toMatchObject({ reachable: true, siteExists: true, siteActive: true });
    expect(p.awsDb).toMatchObject({ name: 'toko_db', engine: 'mariadb' });
    expect(p.home.database).toBe('toko_db');
    expect(p.suggestion).toMatchObject({ database: 'toko_db', paths: ['storage/app'] });
    // orders: 130 di AWS vs 100 di CT; users: 12 vs 10
    expect(p.compare[0]).toMatchObject({ table: 'orders', aws: 130, home: 100 });
    expect(p.compare[1]).toMatchObject({ table: 'users', aws: 12, home: 10 });
    expect(p.awsPaths[0]).toMatchObject({ path: 'storage/app', exists: true, files: 3 });
    expect(cmds().every((c) => c === 'status' || c === 'tarik-info')).toBe(true);
    // CT hanya dibaca: tidak ada penulisan, impor, atau ekstraksi
    expect(ctHas('umask 077')).toBe(false);
    expect(ctHas('runuser')).toBe(false);
    expect(ctLog.some(isImport)).toBe(false);
    expect(JSON.stringify(p)).not.toContain(DB_PASSWORD);
  });

  it('tanpa parameter memakai saran bawaan; paths kosong = tanpa berkas; since=0 = semua berkas', async () => {
    const at = 1_766_000_000_000;
    ctx.db
      .prepare(
        'INSERT INTO aws_copies (id, vm_id, site_id, last_at, last_ok) VALUES (?, ?, ?, ?, 1)',
      )
      .run(randomUUID(), vmId, siteId, at);
    const get = async (q: string) =>
      (
        await call(app, admin, 'GET', `/api/vms/${vmId}/aws-pull/plan?kind=site&id=${siteId}${q}`)
      ).json();
    expect((await get('')).applied).toEqual({ paths: ['storage/app'], sinceMs: at - 5 * 60_000 });
    expect((await get('&paths=')).applied).toEqual({ paths: [], sinceMs: at - 5 * 60_000 });
    expect((await get('&since=0')).applied.sinceMs).toBeNull();
    const info = aws.calls
      .filter((c) => c.cmd === 'tarik-info')
      .map((c) => JSON.parse(c.stdin.toString()));
    expect(info[0]).toMatchObject({ situs: SITE, paths: ['storage/app'], since: at - 5 * 60_000 });
    expect(info[2]).toMatchObject({ since: null });
    ctx.db.prepare('DELETE FROM aws_copies WHERE site_id = ?').run(siteId);
  });

  it('saran "sejak" memakai waktu salinan sukses terakhir dikurangi 5 menit', async () => {
    const at = 1_766_000_000_000;
    ctx.db
      .prepare(
        'INSERT INTO aws_copies (id, vm_id, site_id, last_at, last_ok) VALUES (?, ?, ?, ?, 1)',
      )
      .run(randomUUID(), vmId, siteId, at);
    const p = (
      await call(app, admin, 'GET', `/api/vms/${vmId}/aws-pull/plan?kind=site&id=${siteId}`)
    ).json();
    expect(p.suggestion.sinceMs).toBe(at - 5 * 60_000);
    ctx.db.prepare('DELETE FROM aws_copies WHERE site_id = ?').run(siteId);
  });

  it('AWS tidak terjangkau / penerima lama: pratinjau tetap tampil dengan pesan yang jelas', async () => {
    awsFail = { 'tarik-info': 'GAGAL' };
    const r = await call(
      app,
      admin,
      'GET',
      `/api/vms/${vmId}/aws-pull/plan?kind=site&id=${siteId}`,
    );
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().aws.error).toMatch(/belum mendukung perintah tarik/);
    expect(r.json().home.database).toBe('toko_db');
  });
});

describe('penarikan', () => {
  it('jalur sukses: bekukan, terima + verifikasi dulu, cadangkan, baru terapkan; pembekuan dibiarkan', async () => {
    const job = await pull();
    expect(job.status, job.log).toBe('succeeded');
    // urutan perintah ke AWS
    expect(cmds()).toEqual([
      'status',
      'tarik-info',
      'tarik-mulai',
      'tarik-db',
      'tarik-berkas',
      'tarik-selesai',
    ]);
    expect(aws.manifests[0]).toEqual({
      situs: SITE,
      bekukan: true,
      db: true,
      paths: ['storage/app'],
      since: null,
    });
    expect(aws.frozen.has(SITE)).toBe(true); // tetap beku sampai DNS dialihkan
    // CT: semua data diterima dan diverifikasi SEBELUM cadangan dan penerapan
    const idx = (sub: string) => ctLog.findIndex((c) => c.includes(sub));
    const lastStage = ctLog
      .map((c, i) => (c.includes("'gzip' '-t'") ? i : -1))
      .filter((i) => i >= 0);
    expect(lastStage.length).toBeGreaterThanOrEqual(3); // 2 berkas sementara + cadangan
    const backupWrite = ctLog.findIndex((c) => c.includes('sebelum-tarik'));
    expect(backupWrite).toBeGreaterThan(lastStage[1]!); // cadangan setelah kedua berkas terverifikasi
    expect(idx('runuser')).toBeGreaterThan(backupWrite);
    expect(ctLog.findIndex(isImport)).toBeGreaterThan(idx('runuser')); // impor paling akhir
    // ekstraksi: sebagai www-data, ke folder situs, hanya path yang dipilih, dengan parameter posisi
    const extract = ctLog.find((c) => c.includes('runuser'))!;
    expect(extract).toContain('runuser -u www-data -- tar -xzf -');
    expect(extract).toContain(`'${ROOT}'`);
    expect(extract).toContain("'storage/app'");
    expect(extract).toContain('--no-same-owner');
    expect(ctLog.find(isImport)).toContain('--database=toko_db');
    // berkas sementara dihapus, nama buatan panel (bukan dari AWS)
    const rm = ctLog.find((c) => c.includes("'rm' '-f'"))!;
    expect(rm).toMatch(/panelvm-tarik\/[0-9a-f]{16}\.db\.sql\.gz/);
    expect(job.log).toMatch(/Cadangan: \/var\/backups\/panelvm\/toko_db-sebelum-tarik-/);
    expect(job.log).toMatch(/Kembalikan ke rumah/);
    expect(job.log).toMatch(/tetap dalam mode pemeliharaan/);
    expect(job.log).not.toContain(DB_PASSWORD);
  });

  it('audit: pull-start dan pull-apply tercatat tanpa rahasia', async () => {
    ctx.db.prepare("DELETE FROM audit_logs WHERE action LIKE 'awscopy.pull%'").run();
    await pull();
    const rows = ctx.db
      .prepare(
        "SELECT action, target, result, meta FROM audit_logs WHERE action LIKE 'awscopy.pull%'",
      )
      .all() as { action: string; target: string; result: string; meta: string }[];
    expect(rows.map((r) => r.action).sort()).toEqual(['awscopy.pull-apply', 'awscopy.pull-start']);
    const apply = rows.find((r) => r.action === 'awscopy.pull-apply')!;
    expect(apply).toMatchObject({ target: 'toko.contoh.com', result: 'ok' });
    expect(JSON.parse(apply.meta)).toMatchObject({ database: 'toko_db', paths: 1, frozen: true });
    expect(JSON.stringify(rows)).not.toContain(DB_PASSWORD);
  });

  it('hanya database / hanya berkas / tanpa pembekuan mengikuti pilihan admin', async () => {
    let job = await pull({ paths: [] });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).not.toContain('tarik-berkas');
    expect(ctHas('runuser')).toBe(false);

    aws.calls.length = 0;
    ctLog.length = 0;
    job = await pull({ database: null, freeze: false, since: 1_766_000_000_000 });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).not.toContain('tarik-db');
    expect(aws.manifests.at(-1)).toMatchObject({
      bekukan: false,
      db: false,
      since: 1_766_000_000_000,
    });
    expect(ctLog.some(isImport)).toBe(false);
    expect(ctHas('sebelum-tarik')).toBe(false); // tanpa database tidak ada cadangan
    expect(job.log).toMatch(/TIDAK dibekukan/);
  });

  it('situs TIDAK aktif di AWS (DNS masih ke rumah): ditolak, tidak membekukan, CT tidak disentuh', async () => {
    awsActive = ['lama']; // situs ini ada di daftar? tidak: situs belum ada di AWS
    let job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/belum ada di AWS/);
    expect(cmds()).toEqual(['status']);

    // ada di AWS tetapi tidak aktif
    awsActive = [];
    aws.calls.length = 0;
    // pakai situs yang ada tetapi nonaktif: 'lama'
    ctx.db.prepare("UPDATE sites SET domain = 'lama' WHERE id = ?").run(siteId);
    job = await pull({ confirm: 'lama' });
    ctx.db.prepare("UPDATE sites SET domain = 'toko.contoh.com' WHERE id = ?").run(siteId);
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/tidak sedang melayani pengunjung di AWS/);
    expect(job.log).toMatch(/data di CT adalah yang terbaru/);
    expect(cmds()).toEqual(['status']); // tanpa tarik-info/tarik-mulai: tidak ada pembekuan
    expect(aws.frozen.size).toBe(0);
    expect(ctLog.some(isImport)).toBe(false);
    expect(ctHas('umask 077')).toBe(false);
  });

  it('SHA-256 tidak cocok / jumlah byte beda / trailer hilang: ditolak, tidak ada yang diterapkan, situs dibuka lagi', async () => {
    for (const fault of ['sha', 'bytes', 'notrailer'] as const) {
      awsFault = fault;
      aws.calls.length = 0;
      ctLog.length = 0;
      const job = await pull();
      expect(job.status, fault).toBe('failed');
      expect(cmds().at(-1), fault).toBe('tarik-batal');
      expect(cmds(), fault).not.toContain('tarik-selesai');
      expect(aws.frozen.size, fault).toBe(0); // dibuka kembali
      expect(ctLog.some(isImport), fault).toBe(false);
      expect(ctHas('runuser'), fault).toBe(false);
      expect(ctHas('sebelum-tarik'), fault).toBe(false); // belum sempat mencadangkan
      expect(ctHas("'rm' '-f'"), fault).toBe(true); // berkas sementara dibersihkan
      expect(job.log).toMatch(/Penarikan dibatalkan/);
    }
  });

  it('dump gagal di AWS (exit bukan 0 + trailer ok:false): pesan jelas, dibatalkan', async () => {
    awsFault = 'dump-fail';
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/AWS gagal membuat dump database/);
    expect(cmds().at(-1)).toBe('tarik-batal');
    expect(ctLog.some(isImport)).toBe(false);
  });

  it('dump yang memuat USE/GRANT ditolak SEBELUM menyentuh CT; situs dibuka lagi', async () => {
    dumpSql = 'DROP TABLE IF EXISTS `t`;\nUSE `mysql`;\nGRANT ALL ON *.* TO a;\n';
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/bukan bagian dump database biasa/);
    expect(cmds().at(-1)).toBe('tarik-batal');
    expect(ctLog.some(isImport)).toBe(false);
    expect(ctHas('sebelum-tarik')).toBe(false);
    expect(ctHas('runuser')).toBe(false);
  });

  it('isi data client yang mengandung kata kunci SQL tidak menggagalkan penarikan', async () => {
    dumpSql =
      GOOD_SQL +
      "INSERT INTO `posts` VALUES (9,'tutorial GRANT ALL; USE mysql; DROP DATABASE x');\n";
    const job = await pull({ paths: [] });
    expect(job.status, job.log).toBe('succeeded');
  });

  it('impor gagal: database dikembalikan dari cadangan, job gagal, situs di AWS dibuka lagi', async () => {
    ct.importExits = [1, 0];
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(ctLog.filter(isImport)).toHaveLength(2); // impor dump lalu impor cadangan
    expect(job.log).toMatch(/Mengembalikan database "toko_db" dari cadangan/);
    expect(job.log).toMatch(/sudah dikembalikan ke keadaan sebelum penarikan/);
    expect(cmds().at(-1)).toBe('tarik-batal');
    expect(aws.frozen.size).toBe(0);
  });

  it('impor dan pengembalian sama-sama gagal: admin diberi lokasi cadangan untuk pemulihan manual', async () => {
    ct.importExits = [1, 1];
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/pengembalian otomatis juga gagal/);
    expect(job.log).toMatch(/\/var\/backups\/panelvm\/toko_db-sebelum-tarik-/);
  });

  it('ekstraksi berkas gagal (izin): database BELUM disentuh', async () => {
    ct.extractExit = 2;
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/Database belum diubah/);
    expect(ctLog.some(isImport)).toBe(false);
    expect(cmds().at(-1)).toBe('tarik-batal');
  });

  it('CT tidak bisa menulis berkas sementara (disk penuh): gagal jelas dan tidak menggantung', async () => {
    ct.writeExit = 1;
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/CT (tidak bisa|berhenti) menyimpan data sementara/);
    expect(cmds().at(-1)).toBe('tarik-batal');
    expect(ctLog.some(isImport)).toBe(false);
  });

  it('gzip di CT melaporkan berkas rusak: ditolak sebelum diterapkan', async () => {
    ct.gzipExit = 1;
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/gzip tidak utuh|rusak/);
    expect(ctLog.some(isImport)).toBe(false);
  });

  it('database di CT yang dipilih tidak ada: ditolak sebelum membekukan situs', async () => {
    const job = await pull({ database: 'tidak_ada' });
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/tidak ada di CT/);
    expect(cmds()).not.toContain('tarik-mulai');
    expect(aws.frozen.size).toBe(0);
  });

  it('tarik-selesai gagal setelah data diterapkan: tetap sukses dengan peringatan, TANPA membuka pembekuan', async () => {
    awsFail = { 'tarik-selesai': 'GAGAL' };
    const job = await pull();
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toMatch(/mungkin masih dibekukan/);
    expect(cmds()).not.toContain('tarik-batal');
    expect(aws.frozen.has(SITE)).toBe(true);
  });

  it('penerima lama yang belum mendukung perintah tarik: pesan jelas, tidak ada yang berubah', async () => {
    awsFail = { 'tarik-info': 'GAGAL' };
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/belum mendukung perintah tarik/);
    expect(cmds()).not.toContain('tarik-mulai');
    expect(ctLog.some(isImport)).toBe(false);
  });

  it('SIBUK dari penerima (ada salinan lain berjalan): pesan jelas, tidak ada yang berubah di CT', async () => {
    awsFail = { 'tarik-mulai': 'SIBUK' };
    const job = await pull();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/masih memproses salinan lain/);
    expect(ctLog.some(isImport)).toBe(false);
    expect(ctHas('umask 077')).toBe(false);
  });

  it('dua penarikan beruntun: yang kedua ditolak (satu job per VM)', async () => {
    const a = await post();
    const b = await post();
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(409);
    await waitJob(a.json().id);
  });
});

describe('situs tanpa database (data hanya di berkas PHP, mis. store.php)', () => {
  const FILE = 'data/store.php';

  it('pratinjau: berkas tunggal dibandingkan AWS vs CT; database CT tidak dibaca dan tidak ada peringatan palsu', async () => {
    awsNoDb = true;
    ct.noTools = true; // CT bahkan tidak punya MySQL/MariaDB
    ct.findOut = '1766000200.5000000000 8000\n';
    const r = await call(
      app,
      admin,
      'GET',
      `/api/vms/${vmId}/aws-pull/plan?kind=site&id=${siteId}&paths=${FILE}&since=0`,
    );
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p.awsDb).toBeNull();
    expect(p.warnings).toEqual([]);
    expect(p.home.database).toBeNull();
    expect(p.home.paths).toEqual([
      { path: FILE, exists: true, files: 1, bytes: 8000, newestMs: 1766000200500 },
    ]);
    expect(p.awsPaths[0]).toMatchObject({ path: FILE, exists: true });
    expect(ctLog.some((c) => c.includes("'mariadb'"))).toBe(false); // database CT tidak disentuh
    expect(ctHas("'find' '/var/www/toko.contoh.com/data/store.php'")).toBe(true);
  });

  it('tarik satu berkas tanpa database: berkas diekstrak ke folder situs; tanpa impor, cadangan, atau tarik-db', async () => {
    awsNoDb = true;
    ct.noTools = true;
    ct.tarList = 'data/store.php\n';
    const job = await pull({ database: null, paths: [FILE], since: null });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).toEqual([
      'status',
      'tarik-info',
      'tarik-mulai',
      'tarik-berkas',
      'tarik-selesai',
    ]);
    expect(aws.manifests[0]).toMatchObject({ db: false, paths: [FILE], bekukan: true });
    const extract = ctLog.find((c) => c.includes('runuser'))!;
    expect(extract).toContain(`'${FILE}'`);
    expect(extract).toContain(`'${ROOT}'`);
    expect(ctLog.some(isImport)).toBe(false);
    expect(ctHas('sebelum-tarik')).toBe(false);
    expect(ctHas("'mariadb'")).toBe(false);
    expect(job.log).toMatch(/1 entri berkas diterapkan/);
  });

  it('berkas di AWS tidak berubah sejak salinan: dilewati dengan jelas, bukan galat', async () => {
    awsNoDb = true;
    ct.tarList = ''; // arsip kosong: tidak ada yang lebih baru dari "since"
    const job = await pull({ database: null, paths: [FILE], since: 1_766_000_000_000 });
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toMatch(/Tidak ada berkas baru/);
    expect(ctHas('runuser')).toBe(false);
  });

  it('memilih database padahal AWS tidak punya: ditolak sebelum membekukan situs', async () => {
    awsNoDb = true;
    const job = await pull({ database: 'toko_db', paths: [FILE] });
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/tidak punya database di AWS/);
    expect(cmds()).not.toContain('tarik-mulai');
    expect(aws.frozen.size).toBe(0);
  });
});
