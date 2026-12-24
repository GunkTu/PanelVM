import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rotateMasterKey } from '../src/crypto/rotate.js';
import { SecretBox } from '../src/crypto/secrets.js';
import { envDatabase, parseDotenv } from '../src/modules/awscopy/dotenv.js';
import { siteNameOf, tarArgv, type Source } from '../src/modules/awscopy/plan.js';
import { awsFailure, runAws } from '../src/modules/awscopy/remote.js';
import { migrate, openDb } from '../src/db/index.js';
import { startFakeAws, type FakeAws } from './fakeAws.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

// Nilai rahasia yang TIDAK BOLEH muncul di respons, log job, audit, atau notifikasi.
const DB_PASSWORD = 'r4h4s!a#x-JANGAN-BOCOR';
const ENV = `APP_NAME=Toko
DB_CONNECTION=mysql
DB_HOST=127.0.0.1
DB_DATABASE=toko_db
DB_USERNAME=toko_u
DB_PASSWORD="${DB_PASSWORD}"
`;
const ROOT = '/var/www/toko.contoh.com';
const APP_ROOT = '/var/www/chat.contoh.com';
const DUMP = '-- MariaDB dump\nCREATE TABLE t (id int);\n-- Dump completed on 2026-12-24\n';

// ---- keadaan CT tiruan yang bisa diubah per tes ----
const ct = { tarExit: 0, dumpExit: 0, envPresent: true, vendor: true, lock: true, grepHit: false };
const ctLog: string[] = [];

const fakeCt = await startFakeSsh({
  execExit: (c) => {
    ctLog.push(c);
    if (c.includes("'tar'")) return ct.tarExit;
    if (c.includes("'mariadb-dump'")) return ct.dumpExit;
    if (c.includes("'test' '-f'") && c.endsWith(".env'")) return ct.envPresent ? 0 : 1;
    if (c.includes("'test' '-d'") && c.includes('/vendor')) return ct.vendor ? 0 : 1;
    if (c.includes("'test' '-f'") && c.includes('package-lock.json')) return ct.lock ? 0 : 1;
    if (c.includes("'grep'")) return ct.grepHit ? 0 : 1;
    return 0;
  },
  execOut: (c, stdin) => {
    if (c.includes("'du' '-sb'")) return `5000000\t${c.includes(APP_ROOT) ? APP_ROOT : ROOT}\n`;
    if (c.includes("'cat' '--'") && c.endsWith(".env'")) return ENV;
    if (c.includes('command -v')) return 'mariadb\nmariadb-dump\n';
    if (c.includes("'--version'"))
      return 'mariadb  Ver 15.1 Distrib 10.11.6-MariaDB, for debian-linux-gnu (x86_64)';
    if (c.includes("'mariadb'") && /information_schema\.schemata/.test(stdin))
      return 'toko_db\t123456\nlain_db\t10\n';
    if (c.includes("'tar'")) return 'TARDATA-ISI-SITUS';
    if (c.includes("'mariadb-dump'")) return DUMP;
    if (c.includes("'grep'") && ct.grepHit) return `${APP_ROOT}/server.js\n`;
    return '';
  },
});

let awsActive: string[] = [];
let awsFail: Record<string, string> = {};
let awsSilent = false;
let awsHttp = 200;
const awsPhp = ['8.3', '8.5'];
const awsDisk = 8e9;
const aws: FakeAws = await startFakeAws({
  activeSites: () => awsActive,
  fail: () => awsFail,
  silent: () => awsSilent,
  httpStatus: () => awsHttp,
  phpVersions: awsPhp,
  diskFree: awsDisk,
});

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
let siteId = '';
let appId = '';

const nameOf = (c: { cmd: string }) => c.cmd;
const cmds = () => aws.calls.map(nameOf);

async function waitJob(id: string) {
  for (let i = 0; i < 400; i++) {
    const j = (await call(app, admin, 'GET', `/api/vms/${vmId}/jobs/${id}`)).json();
    if (j.status !== 'running') return j as { status: string; log: string };
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job tidak selesai');
}
const start = (body: Record<string, unknown>) =>
  call(app, admin, 'POST', `/api/vms/${vmId}/aws-copy`, body);
const copySite = async (extra: Record<string, unknown> = {}) => {
  const r = await start({ kind: 'site', id: siteId, ...extra });
  expect(r.statusCode, r.body).toBe(202);
  return waitJob(r.json().id as string);
};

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
  appId = randomUUID();
  ctx.db
    .prepare(
      "INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, created_at) VALUES (?, ?, 'toko.contoh.com', 'laravel', '8.3', ?, 1)",
    )
    .run(siteId, vmId, ROOT);
  ctx.db
    .prepare(
      "INSERT INTO vm_tasks (id, vm_id, kind, name, domain, runtime, workdir, command, port, created_at) VALUES (?, ?, 'app', 'chat', 'chat.contoh.com', 'node', ?, 'npm start', 3001, 1)",
    )
    .run(appId, vmId, APP_ROOT);
  ctx.db
    .prepare(
      "INSERT INTO vm_tasks (id, vm_id, kind, name, site_id, workdir, command, created_at) VALUES (?, ?, 'worker', 'antrean', ?, ?, 'php artisan queue:work', 1)",
    )
    .run(randomUUID(), vmId, siteId, ROOT);
});
afterAll(async () => {
  await app.close();
  await fakeCt.close();
  await aws.close();
});
beforeEach(() => {
  aws.calls.length = 0;
  ctLog.length = 0;
  Object.assign(ct, {
    tarExit: 0,
    dumpExit: 0,
    envPresent: true,
    vendor: true,
    lock: true,
    grepHit: false,
  });
  awsActive = [];
  awsFail = {};
  awsSilent = false;
  awsHttp = 200;
});

async function configureAws() {
  const put = await call(app, admin, 'PUT', '/api/admin/aws', {
    host: '127.0.0.1',
    port: aws.port,
    username: 'ubuntu',
  });
  expect(put.statusCode, put.body).toBe(200);
  const fp = (await call(app, admin, 'POST', '/api/admin/aws/scan')).json().fingerprint as string;
  const ok = await call(app, admin, 'POST', '/api/admin/aws/approve', { fingerprint: fp });
  expect(ok.statusCode, ok.body).toBe(200);
}

describe('unit', () => {
  it('parseDotenv: kutip, export, komentar, escape', () => {
    const v = parseDotenv(
      `# komentar\nexport A=1\nB="x y # bukan komentar"\nC='tanda $ literal'\nD=nilai # komentar\nE="a\\"b"\nbukan baris\n`,
    );
    expect(v).toMatchObject({
      A: '1',
      B: 'x y # bukan komentar',
      C: 'tanda $ literal',
      D: 'nilai',
      E: 'a"b',
    });
    expect(envDatabase({ DB_CONNECTION: 'pgsql', DB_DATABASE: 'x' }).engine).toBe('pgsql');
    expect(envDatabase({ DB_DATABASE: 'x' }).engine).toBe('mysql');
    expect(envDatabase({ DB_CONNECTION: 'sqlite' }).engine).toBe('other');
  });

  it('nama situs di AWS deterministik dan memenuhi ^[a-z0-9][a-z0-9-]{0,30}$', () => {
    for (const d of ['toko.contoh.com', 'a-b.c.id', `${'panjang'.repeat(10)}.contoh.com`]) {
      const n = siteNameOf(d);
      expect(n).toMatch(/^[a-z0-9][a-z0-9-]{0,30}$/);
      expect(siteNameOf(d)).toBe(n);
    }
    expect(siteNameOf('toko.contoh.com')).toBe('toko-contoh-com');
  });

  it('tar: argv tetap, tanpa .env/.git/node_modules, env kustom ikut dikecualikan', () => {
    const src = { rootPath: ROOT, envRel: '.env.production' } as Source;
    const a = tarArgv(src);
    expect(a.slice(0, 5)).toEqual(['tar', '-C', ROOT, '-czf', '-']);
    expect(a).toContain('--exclude=./.env');
    expect(a).toContain('--exclude=./.git');
    expect(a).toContain('--exclude=node_modules');
    expect(a).toContain('--exclude=./.env.production');
    expect(a.at(-1)).toBe('.');
  });

  it('galat AWS diterjemahkan ke pesan Indonesia dan teks dari AWS dirapikan', () => {
    expect(awsFailure('SITUS_AKTIF').message).toMatch(/sedang melayani pengunjung di AWS/);
    expect(awsFailure('SITUS_AKTIF').message).toMatch(/Timpa data di AWS/);
    // MODE_AKTIF sudah tidak dipakai penerima: tidak lagi punya perlakuan khusus
    expect(awsFailure('MODE_AKTIF').code).toBe('aws_failed');
    const e = awsFailure('GAGAL', 'baris1\u0000\nbaris2'.padEnd(500, 'x'));
    expect(e.message).not.toContain('\u0000');
    expect(e.message.length).toBeLessThan(500);
  });

  it('runAws hanya menerima perintah dan id job yang valid (tanpa menyentuh jaringan)', () => {
    const fake = { exec: () => {} } as unknown as Parameters<typeof runAws>[0];
    expect(() => runAws(fake, 'terapkan', { job: 'bukan-job; rm -rf /' })).toThrow();
    expect(() => runAws(fake, 'terapkan')).toThrow();
    expect(() => runAws(fake, 'status', { job: '0123456789abcdef' })).toThrow();
    expect(() => runAws(fake, 'rm' as never)).toThrow();
  });
});

describe('otorisasi: hanya admin', () => {
  const eps: [string, string, unknown?][] = [
    ['GET', '/api/admin/aws'],
    ['PUT', '/api/admin/aws', { host: '127.0.0.1' }],
    ['DELETE', '/api/admin/aws'],
    ['POST', '/api/admin/aws/regenerate-key'],
    ['POST', '/api/admin/aws/scan'],
    ['POST', '/api/admin/aws/approve', { fingerprint: `SHA256:${'A'.repeat(43)}` }],
    ['POST', '/api/admin/aws/test'],
  ];
  it('tanpa login 401; client (pemilik VM maupun bukan) 403 di semua endpoint pengaturan', async () => {
    for (const [m, p, b] of eps) {
      expect((await call(app, null, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(401);
      for (const c of [owner, other])
        expect((await call(app, c, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(403);
    }
  });

  it('endpoint per situs: client 403 (termasuk pemilik VM), tanpa login 401, tidak ada perintah ke CT/AWS', async () => {
    const base = `/api/vms/${vmId}/aws-copy`;
    const q = `kind=site&id=${siteId}`;
    const list: [string, string, unknown?][] = [
      ['GET', base],
      ['GET', `${base}/plan?${q}`],
      ['POST', base, { kind: 'site', id: siteId }],
      ['POST', base, { kind: 'site', id: siteId, overwrite: true }],
      ['GET', `${base}/dump?database=toko_db`],
    ];
    ctLog.length = 0;
    for (const [m, p, b] of list) {
      expect((await call(app, null, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(401);
      for (const c of [owner, other])
        expect((await call(app, c, m as 'GET', p, b)).statusCode, `${m} ${p}`).toBe(403);
    }
    expect(ctLog).toHaveLength(0);
    expect(aws.calls).toHaveLength(0);
  });
});

describe('pengaturan koneksi AWS', () => {
  it('belum diatur: GET menunjukkan configured=false dan salin ditolak dengan petunjuk', async () => {
    expect((await call(app, admin, 'GET', '/api/admin/aws')).json()).toEqual({ configured: false });
    const r = await start({ kind: 'site', id: siteId });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('aws_not_configured');
  });

  it('simpan, kunci terenkripsi dan tidak pernah dikirim; host key harus disetujui', async () => {
    const put = await call(app, admin, 'PUT', '/api/admin/aws', {
      host: '127.0.0.1',
      port: aws.port,
      username: 'ubuntu',
    });
    expect(put.statusCode).toBe(200);
    const pub = put.json();
    expect(pub.publicKey).toMatch(/^ssh-ed25519 /);
    expect(pub.hostKeyApproved).toBe(false);
    expect(JSON.stringify(pub)).not.toMatch(/PRIVATE KEY/);
    const row = ctx.db.prepare('SELECT ssh_private_key_enc AS e FROM aws_target').get() as {
      e: string;
    };
    expect(row.e).not.toMatch(/PRIVATE KEY/);
    expect(ctx.box.decrypt(row.e, 'aws.key:1')).toMatch(/PRIVATE KEY/);
    expect(JSON.stringify((await call(app, admin, 'GET', '/api/admin/aws')).json())).not.toMatch(
      /PRIVATE KEY/,
    );

    // belum disetujui: tes koneksi ditolak dengan pesan khusus AWS
    const t = await call(app, admin, 'POST', '/api/admin/aws/test');
    expect(t.statusCode).toBe(409);
    expect(t.json().error).toBe('host_key_unapproved');
    expect(t.json().message).toMatch(/AWS/);
    expect(aws.calls).toHaveLength(0);

    // persetujuan dengan fingerprint salah ditolak
    const bad = await call(app, admin, 'POST', '/api/admin/aws/approve', {
      fingerprint: `SHA256:${'A'.repeat(43)}`,
    });
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error).toBe('aws_fingerprint_mismatch');

    await configureAws();
    const ok = await call(app, admin, 'POST', '/api/admin/aws/test');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().status).toMatchObject({
      activeDomains: [],
      phpVersions: ['8.3', '8.5'],
      sites: 1,
    });
    expect(ok.json().status).not.toHaveProperty('mode');
  });

  it('host key berubah ditolak dengan pesan khusus AWS; mengganti alamat mereset persetujuan', async () => {
    ctx.db
      .prepare('UPDATE aws_target SET host_key_fingerprint = ?')
      .run(`SHA256:${'A'.repeat(43)}`);
    const t = await call(app, admin, 'POST', '/api/admin/aws/test');
    expect(t.statusCode).toBe(409);
    expect(t.json().error).toBe('host_key_changed');
    expect(t.json().message).toMatch(/server AWS/);
    expect(aws.calls).toHaveLength(0);

    await call(app, admin, 'PUT', '/api/admin/aws', { host: '127.0.0.1', port: aws.port + 1 });
    expect((await call(app, admin, 'GET', '/api/admin/aws')).json().hostKeyApproved).toBe(false);
    await configureAws(); // kembali ke penerima tiruan yang benar dan setujui ulang
    expect((await call(app, admin, 'POST', '/api/admin/aws/test')).statusCode).toBe(200);
  });

  it('validasi input: alamat dan user berbahaya ditolak', async () => {
    for (const body of [
      { host: '-oProxyCommand=id' },
      { host: 'a b' },
      { host: '127.0.0.1;id' },
      { host: '127.0.0.1', username: 'root; id' },
      { host: '127.0.0.1', port: 70000 },
    ])
      expect(
        (await call(app, admin, 'PUT', '/api/admin/aws', body)).statusCode,
        JSON.stringify(body),
      ).toBe(400);
  });

  it('rotasi master key ikut mengenkripsi ulang kunci AWS (pada database terpisah)', () => {
    const db = openDb(':memory:');
    migrate(db);
    const oldBox = new SecretBox(Buffer.alloc(32, 7));
    const newBox = new SecretBox(Buffer.alloc(32, 9));
    db.prepare(
      "INSERT INTO aws_target (id, host, ssh_private_key_enc, ssh_public_key, created_at) VALUES (1, 'h', ?, 'pub', 1)",
    ).run(oldBox.encrypt('KUNCI-AWS', 'aws.key:1'));
    expect(rotateMasterKey(db, oldBox, newBox).awsKeys).toBe(1);
    const row = db.prepare('SELECT ssh_private_key_enc AS e FROM aws_target').get() as {
      e: string;
    };
    expect(newBox.decrypt(row.e, 'aws.key:1')).toBe('KUNCI-AWS');
    expect(() => oldBox.decrypt(row.e, 'aws.key:1')).toThrow();
    db.close();
  });
});

describe('rencana (dialog konfirmasi)', () => {
  it('membaca CT (hanya baca), mengisi database dari .env, dan tidak membocorkan rahasia', async () => {
    ctLog.length = 0;
    const r = await call(
      app,
      admin,
      'GET',
      `/api/vms/${vmId}/aws-copy/plan?kind=site&id=${siteId}`,
    );
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p.source).toMatchObject({
      domain: 'toko.contoh.com',
      type: 'laravel',
      php: '8.3',
      docroot: 'public',
    });
    expect(p.awsName).toBe('toko-contoh-com');
    expect(p.envPresent).toBe(true);
    expect(p.envDb).toEqual({
      engine: 'mysql',
      database: 'toko_db',
      username: 'toko_u',
      host: '127.0.0.1',
    });
    expect(p.databases.map((d: { name: string }) => d.name)).toEqual(['toko_db', 'lain_db']);
    expect(p.dbEngine).toMatchObject({ flavor: 'mariadb', managed: true });
    expect(p.suggestion.workers).toBe(true);
    expect(JSON.stringify(p)).not.toContain(DB_PASSWORD);
    // hanya perintah baca di CT
    for (const c of ctLog) expect(c).not.toMatch(/'(rm|mv|cp|tee|chmod|chown|sed|dd|mkdir|touch)'/);
    // ke AWS hanya `status` (baca); tidak ada perintah yang mengubah apa pun
    expect(cmds().every((c) => c === 'status')).toBe(true);
  });

  it('menyertakan keadaan situs ini di AWS: aktif, tidak aktif, dan situs lain yang aktif', async () => {
    const url = `/api/vms/${vmId}/aws-copy/plan?kind=site&id=${siteId}`;
    const a = (await call(app, admin, 'GET', url)).json().aws;
    expect(a).toMatchObject({
      configured: true,
      approved: true,
      reachable: true,
      siteActive: false,
    });
    awsActive = ['lain-contoh-com'];
    const b = (await call(app, admin, 'GET', url)).json().aws;
    expect(b).toMatchObject({ siteActive: false, activeDomains: ['lain-contoh-com.contoh.com'] });
    awsActive = ['toko-contoh-com'];
    const c = (await call(app, admin, 'GET', url)).json().aws;
    expect(c).toMatchObject({ siteActive: true, siteExists: true });
    awsSilent = true; // AWS tidak menjawab: dialog tetap terbuka, dengan keterangan
    const d = (await call(app, admin, 'GET', url)).json().aws;
    expect(d.reachable).toBe(false);
    expect(d.error).toBeTruthy();
  });

  it('peringatan: Laravel tanpa vendor, Node port tetap, tanpa package-lock', async () => {
    ct.vendor = false;
    const l = (
      await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/plan?kind=site&id=${siteId}`)
    ).json();
    expect(l.warnings.join(' ')).toMatch(/vendor/);
    ct.grepHit = true;
    ct.lock = false;
    const n = (
      await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/plan?kind=app&id=${appId}`)
    ).json();
    expect(n.source).toMatchObject({ type: 'node', start: 'npm start', docroot: '' });
    expect(n.warnings.join(' ')).toMatch(/port tetap/);
    expect(n.warnings.join(' ')).toMatch(/package-lock/);
  });

  it('situs/aplikasi tidak ada atau id salah: 404 / 400', async () => {
    expect(
      (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/plan?kind=site&id=${randomUUID()}`))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/plan?kind=site&id=bukan-uuid`))
        .statusCode,
    ).toBe(400);
  });
});

describe('salin situs ke AWS', () => {
  it('berhasil: urutan perintah, isi kiriman, manifest, dan keadaan tersimpan', async () => {
    const job = await copySite({ extraDomains: ['www.toko.contoh.com'] });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).toEqual([
      'status',
      'mulai',
      'kirim-berkas',
      'kirim-env',
      'kirim-db',
      'terapkan',
    ]);

    const manifest = JSON.parse(aws.calls[1]!.stdin.toString('utf8'));
    expect(manifest).toMatchObject({
      name: 'toko-contoh-com',
      domains: ['toko.contoh.com', 'www.toko.contoh.com'],
      type: 'laravel',
      docroot: 'public',
      php: '8.3',
      workers: true,
      database: { name: 'toko_db', copy: true },
    });
    expect(manifest.database.engine).toMatch(/mariadb 10\.11\.6/);
    expect(manifest.size).toBeGreaterThan(5_000_000);

    // setiap panggilan memakai id job dari AWS, perintah mentah tanpa kutip
    for (const c of aws.calls.slice(2)) expect(c.job).toBe('0123456789abcdef');
    expect(aws.calls[2]!.raw).toBe('kirim-berkas 0123456789abcdef');
    expect(aws.calls[2]!.stdin.toString()).toBe('TARDATA-ISI-SITUS');
    expect(aws.calls[3]!.stdin.toString()).toBe(ENV);
    expect(gunzipSync(aws.calls[4]!.stdin).toString()).toBe(DUMP);

    const st = (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy`)).json();
    const item = st.items.find((i: { id: string }) => i.id === siteId);
    expect(item).toMatchObject({
      kind: 'site',
      lastOk: true,
      failedStep: null,
      summary: { httpStatus: 200, ssl: false, port: 8001 },
    });
    expect(job.log).toMatch(/SSL belum terpasang/);
    expect(job.log).toContain('contoh peringatan dari AWS');
  });

  it('rahasia tidak bocor: .env, password database, dan kunci tidak ada di log job, audit, notifikasi', async () => {
    const job = await copySite();
    expect(job.status).toBe('succeeded');
    const audit = JSON.stringify(ctx.db.prepare('SELECT * FROM audit_logs').all());
    const notes = JSON.stringify(ctx.db.prepare('SELECT * FROM notifications').all());
    const jobs = JSON.stringify(ctx.db.prepare('SELECT * FROM jobs').all());
    for (const blob of [job.log, audit, notes, jobs]) {
      expect(blob).not.toContain(DB_PASSWORD);
      expect(blob).not.toMatch(/PRIVATE KEY/);
    }
    // perintah ke CT tidak memuat password (mis. di argumen)
    for (const c of ctLog) expect(c).not.toContain(DB_PASSWORD);
    expect(audit).toContain('awscopy.start');
  });

  it('aplikasi Node: tipe node, perintah mulai, tanpa docroot/php', async () => {
    const r = await start({ kind: 'app', id: appId, database: { mode: 'none' } });
    expect(r.statusCode, r.body).toBe(202);
    const job = await waitJob(r.json().id);
    expect(job.status, job.log).toBe('succeeded');
    const m = JSON.parse(aws.calls[1]!.stdin.toString('utf8'));
    expect(m).toMatchObject({
      name: 'chat-contoh-com',
      domains: ['chat.contoh.com'],
      type: 'node',
      docroot: '',
      php: '',
      start: 'npm start',
      workers: false,
      database: null,
    });
    expect(cmds()).not.toContain('kirim-db');
  });

  it('mode manual: database disiapkan (copy=false) dan data tidak dikirim', async () => {
    const job = await copySite({ database: { mode: 'manual', name: 'toko_db' } });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).not.toContain('kirim-db');
    expect(JSON.parse(aws.calls[1]!.stdin.toString('utf8')).database).toMatchObject({
      name: 'toko_db',
      copy: false,
    });
  });

  it('terapkan sukses tetapi aplikasi di AWS error (HTTP 500): tampil sebagai peringatan, bukan sukses penuh', async () => {
    awsHttp = 500;
    const job = await copySite();
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toMatch(/\[PERINGATAN\].*HTTP 500/);
    expect(job.log).toMatch(/Selesai dengan peringatan/);
    const item = (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy`))
      .json()
      .items.find((i: { id: string }) => i.id === siteId);
    expect(item).toMatchObject({ lastOk: true, summary: { httpStatus: 500, appError: true } });
  });

  it('tanpa .env: kirim-env dilewati', async () => {
    ct.envPresent = false;
    const job = await copySite({ database: { mode: 'none' } });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).not.toContain('kirim-env');
  });

  it('tanpa situs aktif di AWS: salin biasa sukses dan manifest tidak memuat "timpa"', async () => {
    const job = await copySite();
    expect(job.status, job.log).toBe('succeeded');
    const manifest = JSON.parse(aws.calls[1]!.stdin.toString('utf8'));
    expect('timpa' in manifest).toBe(false);
  });

  it('situs LAIN sedang aktif di AWS: situs ini tetap bisa disalin (tidak ada penolakan global)', async () => {
    awsActive = ['lain-contoh-com', 'lama'];
    const job = await copySite();
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).toContain('terapkan');
    expect('timpa' in JSON.parse(aws.calls[1]!.stdin.toString('utf8'))).toBe(false);
  });

  it('situs ini aktif di AWS tanpa konfirmasi: tidak ada yang dikirim, galat jelas, pilihan ditawarkan', async () => {
    awsActive = ['toko-contoh-com'];
    ctLog.length = 0;
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/sedang melayani pengunjung di AWS/);
    expect(job.log).toMatch(/Timpa data di AWS/);
    expect(cmds()).toEqual(['status']); // tanpa mulai/kirim apa pun
    expect(ctLog).toHaveLength(0); // CT bahkan belum dibaca
    const item = (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy`))
      .json()
      .items.find((i: { id: string }) => i.id === siteId);
    expect(item).toMatchObject({ lastOk: false, failedStep: 'aktif' });
    expect(
      JSON.stringify(
        ctx.db.prepare("SELECT * FROM audit_logs WHERE action = 'awscopy.overwrite'").all(),
      ),
    ).toContain('"result":"denied"');
  });

  it('situs ini aktif di AWS dengan konfirmasi timpa: manifest timpa=true dan salinan berjalan, tercatat di audit', async () => {
    awsActive = ['toko-contoh-com'];
    const job = await copySite({ overwrite: true });
    expect(job.status, job.log).toBe('succeeded');
    expect(cmds()).toEqual([
      'status',
      'mulai',
      'kirim-berkas',
      'kirim-env',
      'kirim-db',
      'terapkan',
    ]);
    expect(JSON.parse(aws.calls[1]!.stdin.toString('utf8')).timpa).toBe(true);
    const rows = ctx.db
      .prepare(
        "SELECT * FROM audit_logs WHERE action IN ('awscopy.overwrite', 'awscopy.start') ORDER BY id DESC LIMIT 2",
      )
      .all() as {
      action: string;
      user_id: string;
      target: string;
      result: string;
      meta: string | null;
    }[];
    const ow = rows.find((r) => r.action === 'awscopy.overwrite')!;
    expect(ow).toMatchObject({ result: 'ok', target: 'toko.contoh.com' });
    expect(ow.user_id).toBeTruthy();
    expect(rows.find((r) => r.action === 'awscopy.start')!.meta).toContain('"overwrite":true');
  });

  it('timpa dipilih tetapi situs tidak aktif: "timpa" tidak dikirim', async () => {
    const job = await copySite({ overwrite: true });
    expect(job.status, job.log).toBe('succeeded');
    expect('timpa' in JSON.parse(aws.calls[1]!.stdin.toString('utf8'))).toBe(false);
  });

  it('SITUS_AKTIF dari penerima (status lama sebelum klik): bukan kegagalan umum, pilihan timpa ditawarkan', async () => {
    awsFail = { mulai: 'SITUS_AKTIF' };
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/sedang melayani pengunjung di AWS/);
    expect(job.log).not.toMatch(/AWS gagal memproses permintaan/);
    const item = (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy`))
      .json()
      .items.find((i: { id: string }) => i.id === siteId);
    expect(item).toMatchObject({ failedStep: 'aktif' });
    expect(cmds()).not.toContain('batal'); // belum ada job di AWS yang perlu dibatalkan
  });

  it('versi PHP belum ada di AWS: gagal sebelum mulai', async () => {
    const aws2 = await startFakeAws({ phpVersions: ['8.5'] });
    try {
      await call(app, admin, 'PUT', '/api/admin/aws', { host: '127.0.0.1', port: aws2.port });
      const fp = (await call(app, admin, 'POST', '/api/admin/aws/scan')).json().fingerprint;
      await call(app, admin, 'POST', '/api/admin/aws/approve', { fingerprint: fp });
      const job = await copySite();
      expect(job.status).toBe('failed');
      expect(job.log).toMatch(/PHP/);
      expect(aws2.calls.map(nameOf)).toEqual(['status']);
    } finally {
      await aws2.close();
      await call(app, admin, 'PUT', '/api/admin/aws', { host: '127.0.0.1', port: aws.port });
      await configureAws();
    }
  });

  it('disk AWS tidak cukup: gagal sebelum mulai', async () => {
    const aws2 = await startFakeAws({ diskFree: 1_000 });
    try {
      await call(app, admin, 'PUT', '/api/admin/aws', { host: '127.0.0.1', port: aws2.port });
      const fp = (await call(app, admin, 'POST', '/api/admin/aws/scan')).json().fingerprint;
      await call(app, admin, 'POST', '/api/admin/aws/approve', { fingerprint: fp });
      const job = await copySite();
      expect(job.status).toBe('failed');
      expect(job.log).toMatch(/Disk/i);
      expect(aws2.calls.map(nameOf)).toEqual(['status']);
    } finally {
      await aws2.close();
      await call(app, admin, 'PUT', '/api/admin/aws', { host: '127.0.0.1', port: aws.port });
      await configureAws();
    }
  });

  it('dump gagal di CT: terapkan TIDAK dipanggil, kiriman dibatalkan, langkah database tercatat', async () => {
    ct.dumpExit = 2;
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(cmds()).not.toContain('terapkan');
    expect(cmds().at(-1)).toBe('batal');
    expect(job.log).toMatch(/Salin tanpa data database/);
    const item = (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy`))
      .json()
      .items.find((i: { id: string }) => i.id === siteId);
    expect(item).toMatchObject({ lastOk: false, failedStep: 'database' });

    // jalur manual: coba lagi tanpa data database
    aws.calls.length = 0;
    const retry = await copySite({ database: { mode: 'manual', name: 'toko_db' } });
    expect(retry.status, retry.log).toBe('succeeded');
    expect(cmds()).toContain('terapkan');
  });

  it('arsip gagal di CT (tar exit 2): terapkan tidak dipanggil', async () => {
    ct.tarExit = 2;
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(cmds()).not.toContain('terapkan');
    expect(cmds().at(-1)).toBe('batal');
    expect(job.log).toMatch(/Pengarsipan/);
  });

  it('tar exit 1 (berkas berubah saat dibaca) hanya peringatan', async () => {
    ct.tarExit = 1;
    const job = await copySite();
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toMatch(/berubah saat dibaca/);
  });

  it('AWS menolak data (DATA_RUSAK): job gagal, pesan jelas, dibatalkan', async () => {
    awsFail = { 'kirim-db': 'DATA_RUSAK' };
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/terpotong atau rusak/);
    expect(cmds()).not.toContain('terapkan');
    expect(cmds().at(-1)).toBe('batal');
  });

  it('penerima di AWS belum terpasang (tanpa JSON): pesan jelas', async () => {
    awsSilent = true;
    const job = await copySite();
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/tidak dikenali/);
  });

  it('dua klik beruntun tidak membuat dua job', async () => {
    const [a, b] = await Promise.all([
      start({ kind: 'site', id: siteId }),
      start({ kind: 'site', id: siteId }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([202, 409]);
    const ok = a.statusCode === 202 ? a : b;
    await waitJob(ok.json().id);
    expect(cmds().filter((c) => c === 'mulai')).toHaveLength(1);
  });

  it('validasi input: domain tambahan berbahaya, domain dobel, database tanpa nama', async () => {
    for (const body of [
      { extraDomains: ['a.com;id'] },
      { extraDomains: ['toko.contoh.com'] },
      { database: { mode: 'name' } },
      { database: { mode: 'name', name: 'x;drop' } },
      { dbUser: 'toko' },
      { kind: 'site', id: 'bukan-uuid' },
    ]) {
      const r = await start({ kind: 'site', id: siteId, ...body });
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(aws.calls).toHaveLength(0);
  });

  it('database yang dipilih tidak ada di CT: gagal sebelum mengirim data', async () => {
    const job = await copySite({ database: { mode: 'name', name: 'tidak_ada' } });
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/tidak ditemukan di CT/);
    expect(cmds()).toEqual(['status']);
  });
});

describe('unduh dump manual', () => {
  it('admin: .sql.gz dialirkan; database tak dikenal 404; nama berbahaya 400; tercatat di audit', async () => {
    const r = await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/dump?database=toko_db`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/toko_db-\d{8}\.sql\.gz/);
    expect(r.headers['content-type']).toBe('application/gzip');
    expect(gunzipSync(r.rawPayload).toString()).toBe(DUMP);
    expect(
      (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/dump?database=ghaib`)).statusCode,
    ).toBe(404);
    expect(
      (await call(app, admin, 'GET', `/api/vms/${vmId}/aws-copy/dump?database=x;id`)).statusCode,
    ).toBe(400);
    expect(JSON.stringify(ctx.db.prepare('SELECT action FROM audit_logs').all())).toContain(
      'awscopy.dump',
    );
  });
});
