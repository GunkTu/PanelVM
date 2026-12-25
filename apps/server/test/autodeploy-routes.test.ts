import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

const DEBIAN =
  'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n';
const POLICY = [
  'nginx:\n  Candidate: 1.22.1-9',
  'apache2:\n  Candidate: 2.4.57-2',
  'mariadb-server:\n  Candidate: 1:10.11.6-0+deb12u1',
  'redis-server:\n  Candidate: 5:7.0.15-1',
  'nodejs:\n  Candidate: 18.19.0+dfsg-6',
  'python3:\n  Candidate: 3.11.2-1',
].join('\n');

interface Snap {
  files: Record<string, string>;
  markers: string[];
  wsgi?: string[];
}
let snap: Snap = { files: {}, markers: [] };
let failCommand: RegExp | null = null;
/** Keluaran `ss -ltnH` di VM palsu (port yang sedang didengarkan). */
let listening = '';
const execLog: { command: string; stdin: string }[] = [];

const snapshotOut = (token: string): string =>
  [
    `${token}:LS`,
    'a',
    'b',
    ...Object.entries(snap.files).flatMap(([f, text]) => [`${token}:FILE:${f}`, text]),
    `${token}:MARK`,
    ...snap.markers,
    `${token}:WSGI`,
    ...(snap.wsgi ?? []),
    `${token}:END`,
    '',
  ].join('\n');

const fake = await startFakeSsh({
  execLog,
  execExit: (c) => {
    if (failCommand?.test(c)) return 1;
    // pemeriksaan "sudah ada?" di VM selalu menjawab tidak ada
    if (/'test' '-e'/.test(c) || c.includes('test -n "$(ls -A')) return 1;
    return 0;
  },
  execOut: (c, stdin) => {
    if (c.includes("'/etc/os-release'")) return DEBIAN;
    if (c.includes("'ss' '-ltnH'")) return listening;
    if (c.includes("'ls' '-A'")) return 'a\nb\n';
    if (c.includes("'apt-cache' 'policy'")) return POLICY;
    if (c.includes("'apt-cache' 'search'") && c.includes('php'))
      return 'php8.2-fpm - server-side scripting\n';
    if (c.includes('command -v "$c"')) return 'mariadb\nmariadb-dump\n';
    if (c.includes('"$t:LS"')) {
      const token = /'([0-9a-f]{16})'$/.exec(c)?.[1];
      if (token) return snapshotOut(token);
    }
    void stdin;
    return '';
  },
});

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
let otherVmId = '';
let ownerId = '';
const setMaxSites = (userId: string, n: number) =>
  ctx.db.prepare('UPDATE users SET max_sites = ? WHERE id = ?').run(n, userId);
const siteCountOf = (userId: string) =>
  (
    ctx.db
      .prepare(
        'SELECT COUNT(*) AS c FROM sites s JOIN vm_access a ON a.vm_id = s.vm_id WHERE a.user_id = ?',
      )
      .get(userId) as { c: number }
  ).c;
const url = (p = '') => `/api/vms/${vmId}/autodeploy${p}`;
const cmds = () => execLog.map((e) => e.command);
const reset = () => {
  execLog.length = 0;
  failCommand = null;
};

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  ownerId = ownerU.row.id;
  // Batas situs bawaan (5) akan terlampaui oleh rangkaian tes di bawah; tes kuota mengaturnya sendiri.
  setMaxSites(ownerId, 100);
  owner = await login(app, ownerU);
  const otherU = await seedUser(built, 'lain@contoh.com');
  other = await login(app, otherU);
  const mk = async (name: string, userId: string) => {
    const id = (
      await call(app, admin, 'POST', '/api/vms', {
        name,
        host: '127.0.0.1',
        sshPort: fake.port,
        sshUser: 'root',
      })
    ).json().id as string;
    await call(app, admin, 'PUT', `/api/vms/${id}/assignment`, { userId });
    const fp = (await call(app, admin, 'POST', `/api/vms/${id}/host-key/scan`)).json().fingerprint;
    await call(app, admin, 'POST', `/api/vms/${id}/host-key/approve`, { fingerprint: fp });
    return id;
  };
  vmId = await mk('vm-auto', ownerU.row.id);
  otherVmId = await mk('vm-lain', otherU.row.id);
});
afterAll(async () => {
  await app.close();
  await fake.close();
});

async function done(c: Client, vm: string, jobId: string) {
  for (let i = 0; i < 400; i++) {
    const j = (await call(app, c, 'GET', `/api/vms/${vm}/jobs/${jobId}`)).json();
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job tidak selesai');
}

const GIT = 'https://github.com/acme/proyek.git';
async function analyze(name: string, s: Snap, c: Client = owner, vm = vmId) {
  snap = s;
  const r = await call(app, c, 'POST', `/api/vms/${vm}/autodeploy/git`, {
    name,
    url: GIT,
    branch: 'main',
  });
  expect(r.statusCode, r.body).toBe(200);
  const job = await done(c, vm, r.json().job.id);
  expect(job.status, job.log).toBe('succeeded');
  const session = (
    await call(app, c, 'GET', `/api/vms/${vm}/autodeploy/${r.json().session.id}`)
  ).json().session;
  return { id: r.json().session.id as string, session };
}

const laravelSnap = (): Snap => ({
  files: {
    'composer.json': JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }),
    '.env.example': 'APP_NAME=Laravel\nAPP_ENV=local\nDB_CONNECTION=mysql\nDB_PASSWORD=\n',
  },
  markers: ['artisan', 'composer.lock'],
});
const expressSnap = (): Snap => ({
  files: {
    'package.json': JSON.stringify({
      dependencies: { express: '^4.18.0' },
      scripts: { start: 'node server.js' },
    }),
    '.env.example': 'API_KEY=\nGREETING=halo\n',
  },
  markers: ['package-lock.json', 'server.js'],
});
const djangoSnap = (): Snap => ({
  files: { 'requirements.txt': 'Django>=4.2\ngunicorn\n', 'manage.py': '#!/usr/bin/env python\n' },
  markers: [],
  wsgi: ['./mysite/wsgi.py'],
});

const auditFrom = (since: number) =>
  ctx.db
    .prepare('SELECT action, target, result, meta FROM audit_logs WHERE id > ? ORDER BY id')
    .all(since) as { action: string; target: string; result: string; meta: string | null }[];
const auditMark = () =>
  (ctx.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_logs').get() as { m: number }).m;

describe('analisis source', () => {
  it('Laravel dari Git dikenali; sesi siap; rahasia contoh .env tidak bocor ke respons', async () => {
    reset();
    const a = auditMark();
    const { session } = await analyze('blog', laravelSnap());
    expect(session.status).toBe('ready');
    expect(session.analysis).toMatchObject({ family: 'php', framework: 'laravel' });
    expect(session.source).toEqual({ kind: 'git', url: GIT, branch: 'main' });
    const c = cmds();
    expect(c.some((x) => x.includes("'git' 'clone' '--depth' '1' '--branch' 'main'"))).toBe(true);
    expect(c.some((x) => x.includes('GIT_TERMINAL_PROMPT=0'))).toBe(true);
    const rows = auditFrom(a).filter((r) => r.action === 'autodeploy.analyze');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toContain('github.com');
    expect(rows[0]!.meta).not.toContain('acme');
  });

  it('URL Git tidak aman, nama tidak valid, dan arsip bukan zip/tar ditolak (400)', async () => {
    for (const bad of [
      'http://github.com/a/b.git',
      'https://user:pw@github.com/a/b.git',
      'https://github.com/a/b;rm -rf /',
      'ssh://git@github.com/a/b.git',
      'https://github.com/a/b.git?x=$(id)',
    ])
      expect(
        (await call(app, owner, 'POST', url('/git'), { name: 'app', url: bad })).statusCode,
        bad,
      ).toBe(400);
    for (const name of ['Blog', '1app', 'a', 'app name', 'app;id', '../x'])
      expect(
        (await call(app, owner, 'POST', url('/git'), { name, url: GIT })).statusCode,
        name,
      ).toBe(400);
    expect(
      (await call(app, owner, 'POST', url('/git'), { name: 'app', url: GIT, branch: '-x;id' }))
        .statusCode,
    ).toBe(400);
    const r = await app.inject({
      method: 'POST',
      url: url('/upload?name=app&filename=kode.exe'),
      headers: {
        origin: 'https://panel.contoh.com',
        cookie: owner.cookie,
        'x-csrf-token': owner.csrf,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('x'),
    });
    expect(r.statusCode).toBe(400);
  });

  it('jenis tidak dikenali: sesi tetap siap tetapi rencana diblokir dengan penjelasan', async () => {
    reset();
    const { id, session } = await analyze('kosong', { files: {}, markers: [] });
    expect(session.analysis.family).toBe('unknown');
    const p = await call(app, owner, 'POST', url(`/${id}/plan`), {});
    expect(p.statusCode).toBe(200);
    expect(p.json().plan.blockers.join(' ')).toMatch(/tidak dikenali/i);
    const s = await call(app, owner, 'POST', url(`/${id}/start`), {});
    expect(s.statusCode).toBe(409);
    expect(s.json().error).toBe('plan_blocked');
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('otorisasi', () => {
  it('pengguna lain tidak bisa melihat, merencanakan, men-deploy, atau menghapus sesi milik orang lain (404)', async () => {
    reset();
    const { id } = await analyze('milikku', laravelSnap());
    for (const [m, p] of [
      ['GET', ''],
      ['POST', '/plan'],
      ['POST', '/start'],
      ['POST', '/discard'],
    ] as const) {
      // VM milik orang lain
      expect((await call(app, other, m, url(`/${id}${p}`), {})).statusCode, `${m} ${p}`).toBe(404);
      // VM-nya sendiri tetapi sesi bukan miliknya
      expect(
        (await call(app, other, m, `/api/vms/${otherVmId}/autodeploy/${id}${p}`, {})).statusCode,
        `${m} ${p} vm sendiri`,
      ).toBe(404);
    }
    expect((await call(app, other, 'GET', url())).statusCode).toBe(404);
    expect((await call(app, other, 'POST', url('/git'), { name: 'x1', url: GIT })).statusCode).toBe(
      404,
    );
    // daftar sesi hanya memuat milik sendiri
    const mine = (await call(app, owner, 'GET', url())).json().items as { id: string }[];
    expect(mine.some((s) => s.id === id)).toBe(true);
    const theirs = (await call(app, other, 'GET', `/api/vms/${otherVmId}/autodeploy`)).json()
      .items as unknown[];
    expect(theirs).toEqual([]);
    // sesi milik orang lain di VM-nya sendiri tetap hanya bisa dicapai pemilik
    expect((await call(app, owner, 'GET', url(`/${id}`))).statusCode).toBe(200);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('tanpa login 401; id sesi aneh 400', async () => {
    expect((await call(app, null, 'GET', url())).statusCode).toBe(401);
    expect((await call(app, owner, 'GET', url('/bukan-id'))).statusCode).toBe(400);
  });
});

describe('rencana', () => {
  it('Laravel: butuh domain; daftar dependensi dan pemasangan disusun; domain terpakai diblokir', async () => {
    reset();
    const { id } = await analyze('rencana', laravelSnap());
    const p = (await call(app, owner, 'POST', url(`/${id}/plan`), {})).json();
    expect(p.suggestedDomain).toBe('rencana.local');
    expect(p.plan.blockers.join(' ')).toMatch(/Isi domain/);
    expect(p.plan.chosen).toMatchObject({ phpVersion: '8.2', webServer: 'nginx', createDb: true });
    const items = (p.plan.installs as { item: string }[]).map((i) => i.item);
    expect(items).toEqual(
      expect.arrayContaining(['base-tools', 'nginx', 'php', 'composer', 'mariadb']),
    );
    const ok = (
      await call(app, owner, 'POST', url(`/${id}/plan`), { domain: 'rencana.local' })
    ).json();
    expect(ok.plan.blockers).toEqual([]);
    expect(ok.os).toContain('Debian');
    // domain tidak valid ditolak validasi
    expect(
      (await call(app, owner, 'POST', url(`/${id}/plan`), { domain: 'http://x.com/; id' }))
        .statusCode,
    ).toBe(400);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('batas situs per client', () => {
  it('Laravel/statis ikut batas situs, Node/Python tidak, admin tidak dibatasi; batas dinaikkan membuka lagi', async () => {
    reset();
    const used = siteCountOf(ownerId);
    setMaxSites(ownerId, used);
    try {
      const lar = await analyze('kuota-laravel', laravelSnap());
      const body = { domain: 'kuota.contoh.com', createDb: false };
      const plan = (await call(app, owner, 'POST', url(`/${lar.id}/plan`), body)).json();
      expect(plan.plan.blockers.join(' ')).toMatch(
        new RegExp(`Batas situs web akun Anda tercapai \\(${used} dari ${used}\\)`),
      );

      // Tombol Deploy ditolak di server walau browser memaksa; tidak ada job dan tidak ada situs baru.
      const before = siteCountOf(ownerId);
      const start = await call(app, owner, 'POST', url(`/${lar.id}/start`), body);
      expect(start.statusCode).toBe(409);
      expect(start.json().error).toBe('plan_blocked');
      expect(start.json().message).toMatch(/Batas situs web/);
      expect(siteCountOf(ownerId)).toBe(before);
      expect(ctx.jobs.hasRunning(vmId)).toBe(false);

      // Proyek Node/Python tidak membuat baris situs, jadi tidak terkena batas ini.
      const node = await analyze('kuota-node', expressSnap());
      const np = (await call(app, owner, 'POST', url(`/${node.id}/plan`), {})).json();
      expect(np.plan.blockers.join(' ')).not.toMatch(/Batas situs/);

      // Admin tidak dibatasi.
      const adm = await analyze('kuota-admin', laravelSnap(), admin);
      const ap = (
        await call(app, admin, 'POST', url(`/${adm.id}/plan`), { domain: 'adm.contoh.com' })
      ).json();
      expect(ap.plan.blockers.join(' ')).not.toMatch(/Batas situs/);

      // Admin menaikkan batas: blokir hilang.
      setMaxSites(ownerId, used + 1);
      const ok = (await call(app, owner, 'POST', url(`/${lar.id}/plan`), body)).json();
      expect(ok.plan.blockers.join(' ')).not.toMatch(/Batas situs/);

      for (const [c, id] of [
        [owner, lar.id],
        [owner, node.id],
        [admin, adm.id],
      ] as const)
        await call(app, c, 'POST', url(`/${id}/discard`), {});
    } finally {
      setMaxSites(ownerId, 100);
    }
  });
});

describe('deploy Laravel', () => {
  it('memasang dependensi, membuat situs, menyalin source, menyiapkan .env dan menjalankan artisan berurutan', async () => {
    reset();
    const a = auditMark();
    const { id } = await analyze('blog', laravelSnap());
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'blog.contoh.com',
    });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');

    const c = cmds();
    const at = (re: RegExp) => c.findIndex((x) => re.test(x));
    const apt = at(/'apt-get' 'install'.*'nginx'/);
    const conf = c.findIndex(
      (x) => x.includes("'tee'") && x.includes('/etc/nginx/sites-available/blog.contoh.com.conf'),
    );
    const sync = at(/--exclude=\.\/\.env/);
    const composer = at(/'composer'|composer"? /);
    const key = at(/key:generate/);
    const migrate = at(/'migrate' '--force'/);
    for (const i of [apt, conf, sync, key, migrate]) expect(i).toBeGreaterThan(-1);
    expect(conf).toBeGreaterThan(apt);
    expect(sync).toBeGreaterThan(conf);
    expect(key).toBeGreaterThan(sync);
    expect(migrate).toBeGreaterThan(key);
    expect(composer).toBeGreaterThan(-1);

    const envWrite = execLog.find(
      (e) => e.command.includes("'tee'") && e.command.includes('/var/www/blog.contoh.com/.env'),
    )!;
    expect(envWrite.stdin).toContain('APP_ENV=production');
    expect(envWrite.stdin).toContain('APP_DEBUG=false');

    // tercatat sebagai situs biasa di tab Situs Web
    const sites = (await call(app, owner, 'GET', `/api/vms/${vmId}/sites`)).json().items as {
      domain: string;
      kind: string;
      phpVersion: string;
      webServer: string;
    }[];
    expect(sites.find((s) => s.domain === 'blog.contoh.com')).toMatchObject({
      kind: 'laravel',
      phpVersion: '8.2',
      webServer: 'nginx',
    });

    // sumber Git ikut tersimpan di baris situs supaya formulir "Perbarui" nanti terisi otomatis
    expect(
      ctx.db
        .prepare(
          'SELECT git_url, git_branch, keep_paths, updated_at FROM sites WHERE vm_id = ? AND domain = ?',
        )
        .get(vmId, 'blog.contoh.com'),
    ).toEqual({ git_url: GIT, git_branch: 'main', keep_paths: null, updated_at: null });

    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.status).toBe('done');
    expect(s.result).toMatchObject({ kind: 'site', domain: 'blog.contoh.com' });
    // folder staging dibersihkan
    expect(c.some((x) => x.includes("'rm' '-rf' '--' '/var/www/.panel-autodeploy-"))).toBe(true);
    // tidak bisa dijalankan dua kali
    expect(
      (await call(app, owner, 'POST', url(`/${id}/start`), { domain: 'blog.contoh.com' }))
        .statusCode,
    ).toBe(409);
    const act = auditFrom(a)
      .filter((x) => x.action.startsWith('autodeploy.'))
      .map((x) => `${x.action}:${x.result}`);
    expect(act).toEqual(
      expect.arrayContaining([
        'autodeploy.analyze:ok',
        'autodeploy.start:ok',
        'autodeploy.deploy:ok',
      ]),
    );
  });

  const seededSnap = (): Snap => {
    const s = laravelSnap();
    s.files['database/seeders/DatabaseSeeder.php'] =
      '<?php\nclass DatabaseSeeder {\n  public function run(): void { $this->call(RoleSeeder::class); }\n}\n';
    return s;
  };

  it('seeder buatan sendiri dijalankan otomatis sesudah migrasi', async () => {
    reset();
    const { id } = await analyze('berdata', seededSnap());
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'berdata.contoh.com',
    });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');
    const c = cmds();
    const migrate = c.findIndex((x) => /'migrate' '--force'/.test(x));
    expect(c.findIndex((x) => /'db:seed' '--force'/.test(x))).toBeGreaterThan(migrate);
    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.result.warning).toBeUndefined();
  });

  it('seed gagal: deploy tetap sukses dan pengguna diberi tahu', async () => {
    reset();
    const { id } = await analyze('gagalseed', seededSnap());
    reset();
    failCommand = /db:seed/;
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'gagalseed.contoh.com',
    });
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toContain('Data awal belum terisi');
    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.status).toBe('done');
    expect(s.result.warning).toContain('db:seed');
    failCommand = null;
  });

  it('database dibuat otomatis: password hanya di stdin dan .env; tidak masuk perintah, log, maupun audit', async () => {
    reset();
    const a = auditMark();
    const { id } = await analyze('toko', laravelSnap());
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), { domain: 'toko.contoh.com' });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');

    const create = execLog.find((e) => e.stdin.includes('CREATE USER'))!;
    const password = /IDENTIFIED BY '([A-Za-z0-9]+)'/.exec(create.stdin)![1]!;
    expect(password.length).toBeGreaterThanOrEqual(20);
    const env = execLog.find(
      (e) => e.command.includes("'tee'") && e.command.includes('/var/www/toko.contoh.com/.env'),
    )!;
    expect(env.stdin).toContain(`DB_PASSWORD=${password}`);
    expect(env.stdin).toContain('DB_DATABASE=toko_contoh');
    expect(env.stdin).toContain('DB_USERNAME=toko_contoh_u');
    expect(execLog.some((e) => e.command.includes(password))).toBe(false);
    expect(job.log).not.toContain(password);
    expect(JSON.stringify(auditFrom(a))).not.toContain(password);
    expect(
      JSON.stringify(auditFrom(a).filter((x) => x.action === 'autodeploy.db_create')[0]),
    ).toContain('toko_contoh');
  });

  it('gagal sebelum ada yang dibuat (pemasangan): sesi kembali siap untuk dicoba lagi', async () => {
    reset();
    const { id } = await analyze('retry', laravelSnap());
    reset();
    failCommand = /'apt-get' 'install'/;
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'retry.contoh.com',
      createDb: false,
    });
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status).toBe('failed');
    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.status).toBe('ready');
    expect(s.error).toMatch(/gagal/i);
    expect(
      cmds().some(
        (x) =>
          x.includes("'tee'") && x.includes('/etc/nginx/sites-available/retry.contoh.com.conf'),
      ),
    ).toBe(false);
    // diulang tanpa gangguan
    failCommand = null;
    const again = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'retry.contoh.com',
      createDb: false,
    });
    expect((await done(owner, vmId, again.json().job.id)).status).toBe('succeeded');
  });

  it('gagal setelah situs terdaftar: sesi ditutup dengan petunjuk, staging dibersihkan', async () => {
    reset();
    const { id } = await analyze('rusak', laravelSnap());
    reset();
    failCommand = /'migrate' '--force'/;
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'rusak.contoh.com',
    });
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status).toBe('failed');
    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.status).toBe('failed');
    expect(s.created).toBe(true);
    expect(s.error).toMatch(/terdaftar/);
    expect(s.result).toMatchObject({ kind: 'site', domain: 'rusak.contoh.com' });
    expect(
      (await call(app, owner, 'POST', url(`/${id}/start`), { domain: 'rusak.contoh.com' }))
        .statusCode,
    ).toBe(409);
  });

  it('domain yang sudah dipakai ditolak sebelum job dibuat', async () => {
    reset();
    const { id } = await analyze('dobel', laravelSnap());
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'blog.contoh.com',
      createDb: false,
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/sudah dipakai/);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('deploy Node.js dan Python', () => {
  it('Express tanpa domain: proyek tercatat, .env rahasia lewat stdin, unit berjalan, tanpa Nginx', async () => {
    reset();
    const a = auditMark();
    const { id, session } = await analyze('api-toko', expressSnap());
    expect(session.analysis).toMatchObject({ family: 'node-server' });
    expect(session.analysis.env.map((e: { key: string }) => e.key)).toEqual([
      'API_KEY',
      'GREETING',
    ]);
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      port: 'none',
      env: [
        { key: 'API_KEY', value: 'rahasia-sangat-penting' },
        { key: 'GREETING', value: 'halo' },
      ],
    });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');

    const env = execLog.find(
      (e) => e.command.includes("'tee'") && e.command.includes('/var/www/api-toko/.env'),
    )!;
    expect(env.stdin).toBe('API_KEY="rahasia-sangat-penting"\nGREETING="halo"\n');
    expect(execLog.some((e) => e.command.includes('rahasia-sangat-penting'))).toBe(false);
    expect(job.log).not.toContain('rahasia-sangat-penting');
    expect(JSON.stringify(auditFrom(a))).not.toContain('rahasia-sangat-penting');
    const unit = execLog.find(
      (e) => e.command.includes('panelvm-app-api-toko.service') && e.command.includes("'tee'"),
    )!;
    expect(unit.stdin).toContain('ExecStart=/usr/bin/env npm run start');
    expect(unit.stdin).toContain('Environment=PORT=3001');
    expect(cmds().some((x) => x.includes('/etc/nginx/'))).toBe(false);

    const tasks = (await call(app, owner, 'GET', `/api/vms/${vmId}/tasks`)).json().items as {
      name: string;
      kind: string;
      runtime: string;
      port: number;
      domain: string | null;
      setup: string[];
    }[];
    expect(tasks.find((t) => t.name === 'api-toko')).toMatchObject({
      kind: 'app',
      runtime: 'node',
      port: 3001,
      domain: null,
      setup: ['npm ci --no-audit --no-fund'],
    });
  });

  it('Django dengan domain: virtualenv, pip, gunicorn, dan reverse proxy Nginx; Git dipertahankan', async () => {
    reset();
    const { id, session } = await analyze('blog-py', djangoSnap());
    expect(session.analysis).toMatchObject({ family: 'python', framework: 'django' });
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), { domain: 'py.contoh.com' });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');
    const c = cmds();
    const venv = c.findIndex((x) => x.includes("'python3' '-m' 'venv' 'venv'"));
    const pip = c.findIndex((x) => x.includes('venv/bin/pip') && x.includes('requirements.txt'));
    expect(venv).toBeGreaterThan(-1);
    expect(pip).toBeGreaterThan(venv);
    const unit = execLog.find(
      (e) => e.command.includes('panelvm-app-blog-py.service') && e.command.includes("'tee'"),
    )!;
    expect(unit.stdin).toContain('mysite.wsgi:application');
    expect(c.some((x) => x.includes('/etc/nginx/sites-available/py.contoh.com.conf'))).toBe(true);
    // dari Git: .git tidak dikecualikan agar "Pasang ulang" bisa menarik pembaruan
    const sync = c.find(
      (x) => x.includes('--exclude=./.env') && x.includes('/var/www/py.contoh.com'),
    )!;
    expect(sync).not.toContain('--exclude=./.git');
    const tasks = (await call(app, owner, 'GET', `/api/vms/${vmId}/tasks`)).json().items as {
      name: string;
      gitUrl: string | null;
      domain: string | null;
    }[];
    expect(tasks.find((t) => t.name === 'blog-py')).toMatchObject({
      gitUrl: GIT,
      domain: 'py.contoh.com',
    });
  });

  it('nama proyek yang sudah dipakai diblokir pada rencana', async () => {
    reset();
    const { id } = await analyze('api-toko', expressSnap());
    const p = (await call(app, owner, 'POST', url(`/${id}/plan`), {})).json();
    expect(p.plan.blockers.join(' ')).toMatch(/sudah dipakai/);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('env dengan baris baru atau nama aneh ditolak (400) sebelum job dibuat', async () => {
    reset();
    const { id } = await analyze('env-jahat', expressSnap());
    for (const env of [
      [{ key: 'A', value: 'x\nB=1' }],
      [{ key: 'A B', value: 'x' }],
      [
        { key: 'A', value: '1' },
        { key: 'A', value: '2' },
      ],
    ]) {
      const r = await call(app, owner, 'POST', url(`/${id}/start`), { env });
      expect(r.statusCode).toBe(400);
    }
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('situs statis dan hapus sesi', () => {
  it('index.html: situs statis dengan folder dokumen dari analisis', async () => {
    reset();
    const { id, session } = await analyze('statis', {
      files: {},
      markers: ['index.html'],
    });
    expect(session.analysis.family).toBe('static');
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), { domain: 'statis.contoh.com' });
    expect(r.statusCode, r.body).toBe(200);
    expect((await done(owner, vmId, r.json().job.id)).status).toBe('succeeded');
    const sites = (await call(app, owner, 'GET', `/api/vms/${vmId}/sites`)).json().items as {
      domain: string;
      kind: string;
      phpVersion: string | null;
    }[];
    expect(sites.find((s) => s.domain === 'statis.contoh.com')).toMatchObject({
      kind: 'static',
      phpVersion: null,
    });
  });

  it('hapus sesi membersihkan staging di VM dan sesi hilang', async () => {
    reset();
    const { id } = await analyze('buang', laravelSnap());
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/discard`), {});
    expect(r.statusCode).toBe(200);
    expect(
      cmds().some((x) => x.includes(`'rm' '-rf' '--' '/var/www/.panel-autodeploy-${id}'`)),
    ).toBe(true);
    expect((await call(app, owner, 'GET', url(`/${id}`))).statusCode).toBe(404);
  });

  it('batas sesi per pengguna per VM', async () => {
    reset();
    for (const it of (await call(app, owner, 'GET', url())).json().items as { id: string }[])
      await call(app, owner, 'POST', url(`/${it.id}/discard`), {});
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await analyze(`sesi-${i}`, laravelSnap())).id);
    snap = laravelSnap();
    const r = await call(app, owner, 'POST', url('/git'), { name: 'lagi', url: GIT });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('too_many_sessions');
    for (const id of ids) await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('situs utama (default_server)', () => {
  const clearMain = () =>
    ctx.db.prepare('UPDATE sites SET is_default = 0 WHERE vm_id = ?').run(vmId);
  const mainFlag = (domain: string) =>
    (
      ctx.db
        .prepare('SELECT is_default AS d FROM sites WHERE vm_id = ? AND domain = ?')
        .get(vmId, domain) as { d: number } | undefined
    )?.d;
  const confOf = (domain: string) =>
    execLog.find(
      (e) =>
        e.command.includes("'tee'") &&
        e.command.includes(`/etc/nginx/sites-available/${domain}.conf`),
    );
  const touchedStock = () => cmds().some((x) => x.includes("'/etc/nginx/sites-enabled/default'"));
  const deploy = async (name: string, domain: string, extra: Record<string, unknown> = {}) => {
    const { id } = await analyze(name, laravelSnap());
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain,
      createDb: false,
      ...extra,
    });
    expect(r.statusCode, r.body).toBe(200);
    return { id, job: await done(owner, vmId, r.json().job.id) };
  };

  it('situs pertama otomatis jadi situs utama: default_server, halaman bawaan dilepas, tercatat di DB dan audit', async () => {
    clearMain();
    reset();
    const mark = auditMark();
    const { id } = await analyze('utama', laravelSnap());
    const p = (
      await call(app, owner, 'POST', url(`/${id}/plan`), { domain: 'utama.contoh.com' })
    ).json();
    expect(p.plan.defaultSite).toEqual({ offered: true, chosen: true, note: null });
    await call(app, owner, 'POST', url(`/${id}/discard`), {});

    const { job } = await deploy('utama', 'utama.contoh.com');
    expect(job.status, job.log).toBe('succeeded');
    expect(job.log).toContain('Jadikan situs utama');
    expect(confOf('utama.contoh.com')!.stdin).toContain('listen 80 default_server;');
    const stockAt = cmds().findIndex((x) => x.includes("'/etc/nginx/sites-enabled/default'"));
    expect(stockAt).toBeGreaterThan(
      cmds().findIndex((x) => x.includes('/etc/nginx/sites-available/utama.contoh.com.conf')),
    );
    expect(mainFlag('utama.contoh.com')).toBe(1);

    const sites = (await call(app, owner, 'GET', `/api/vms/${vmId}/sites`)).json().items as {
      domain: string;
      isDefault: boolean;
    }[];
    expect(sites.find((s) => s.domain === 'utama.contoh.com')!.isDefault).toBe(true);
    const start = auditFrom(mark).find((x) => x.action === 'autodeploy.start')!;
    expect(JSON.parse(start.meta!)).toMatchObject({ mainSite: true });
  });

  it('sudah ada situs utama lain: tidak ditawarkan dan tidak diganti walau browser memaksa', async () => {
    // keadaan dari tes sebelumnya: utama.contoh.com adalah situs utama
    expect(mainFlag('utama.contoh.com')).toBe(1);
    reset();
    const { id } = await analyze('kedua', laravelSnap());
    const p = (
      await call(app, owner, 'POST', url(`/${id}/plan`), {
        domain: 'kedua.contoh.com',
        makeDefault: true,
      })
    ).json();
    expect(p.plan.defaultSite).toMatchObject({ offered: false, chosen: false });
    expect(p.plan.defaultSite.note).toMatch(/utama\.contoh\.com/);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});

    const { job } = await deploy('kedua', 'kedua.contoh.com', { makeDefault: true });
    expect(job.status, job.log).toBe('succeeded');
    expect(confOf('kedua.contoh.com')!.stdin).not.toContain('default_server');
    expect(touchedStock()).toBe(false);
    expect(mainFlag('kedua.contoh.com')).toBe(0);
    expect(mainFlag('utama.contoh.com')).toBe(1);
  });

  it('pengguna bisa mematikannya: situs biasa, halaman bawaan tidak disentuh', async () => {
    clearMain();
    reset();
    const { job } = await deploy('biasa', 'biasa.contoh.com', { makeDefault: false });
    expect(job.status, job.log).toBe('succeeded');
    expect(confOf('biasa.contoh.com')!.stdin).not.toContain('default_server');
    expect(touchedStock()).toBe(false);
    expect(mainFlag('biasa.contoh.com')).toBe(0);
  });

  it('Apache dan proyek Node/Python tidak ditawari situs utama', async () => {
    clearMain();
    reset();
    const lar = await analyze('apache-x', laravelSnap());
    const ap = (
      await call(app, owner, 'POST', url(`/${lar.id}/plan`), {
        domain: 'apache-x.contoh.com',
        webServer: 'apache',
      })
    ).json();
    expect(ap.plan.chosen.webServer).toBe('apache');
    expect(ap.plan.defaultSite).toMatchObject({ offered: false, chosen: false });
    expect(ap.plan.defaultSite.note).toMatch(/Nginx/);
    await call(app, owner, 'POST', url(`/${lar.id}/discard`), {});

    const node = await analyze('node-utama', expressSnap());
    const np = (
      await call(app, owner, 'POST', url(`/${node.id}/plan`), { domain: 'node-utama.contoh.com' })
    ).json();
    expect(np.plan.defaultSite).toEqual({ offered: false, chosen: false, note: null });
    await call(app, owner, 'POST', url(`/${node.id}/discard`), {});
  });

  it('Nginx menolak situs utama: deploy gagal sebelum ada yang terdaftar, sesi siap diulang tanpa centang', async () => {
    clearMain();
    reset();
    const { id } = await analyze('ditolak', laravelSnap());
    reset();
    failCommand = /'\/etc\/nginx\/sites-enabled\/default'/;
    const r = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'ditolak.contoh.com',
      createDb: false,
    });
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status).toBe('failed');
    expect(mainFlag('ditolak.contoh.com')).toBeUndefined();
    const s = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(s.status).toBe('ready');
    expect(s.created).toBe(false);

    failCommand = null;
    reset();
    const again = await call(app, owner, 'POST', url(`/${id}/start`), {
      domain: 'ditolak.contoh.com',
      createDb: false,
      makeDefault: false,
    });
    expect((await done(owner, vmId, again.json().job.id)).status).toBe('succeeded');
    expect(mainFlag('ditolak.contoh.com')).toBe(0);
  });

  it('pengguna lain tidak bisa memicu deploy (dengan situs utama) di VM milik orang lain', async () => {
    const r = await call(app, other, 'POST', url('/0123456789ab/start'), {
      domain: 'x.contoh.com',
      makeDefault: true,
    });
    expect([403, 404]).toContain(r.statusCode);
  });
});

describe('port akses', () => {
  const clear = () => {
    ctx.db.prepare('UPDATE sites SET is_default = 0, listen_port = NULL WHERE vm_id = ?').run(vmId);
    ctx.db.prepare('UPDATE vm_tasks SET public_port = NULL WHERE vm_id = ?').run(vmId);
    listening = '';
  };
  const confStdin = (file: string) =>
    execLog.find(
      (e) =>
        e.command.includes("'tee'") &&
        e.command.includes(`/etc/nginx/sites-available/${file}.conf`),
    )?.stdin;
  const portOf = (domain: string) =>
    (
      ctx.db
        .prepare('SELECT listen_port AS p FROM sites WHERE vm_id = ? AND domain = ?')
        .get(vmId, domain) as { p: number | null }
    ).p;
  const plan = async (id: string, body: Record<string, unknown>) =>
    (await call(app, owner, 'POST', url(`/${id}/plan`), body)).json().plan;
  const run = async (id: string, body: Record<string, unknown>) => {
    reset();
    const r = await call(app, owner, 'POST', url(`/${id}/start`), { createDb: false, ...body });
    expect(r.statusCode, r.body).toBe(200);
    const job = await done(owner, vmId, r.json().job.id);
    expect(job.status, job.log).toBe('succeeded');
    return (await call(app, owner, 'GET', url(`/${id}`))).json().session.result;
  };

  it('web pertama di port 80; berikutnya otomatis 8001, 8002, melewati port yang sedang dipakai', async () => {
    clear();
    const satu = await analyze('port-satu', laravelSnap());
    expect((await plan(satu.id, { domain: 'satu.contoh.com' })).accessPort).toMatchObject({
      offered: true,
      port: null,
      suggested: 8001,
    });
    expect((await run(satu.id, { domain: 'satu.contoh.com' })).accessPort).toBeNull();
    expect(confStdin('satu.contoh.com')).toContain('listen 80 default_server;');
    expect(portOf('satu.contoh.com')).toBeNull();

    const dua = await analyze('port-dua', laravelSnap());
    const p = await plan(dua.id, { domain: 'dua.contoh.com' });
    expect(p.accessPort).toMatchObject({ port: 8001 });
    expect(p.steps.at(-1)).toContain('port 8001');
    const mark = auditMark();
    expect((await run(dua.id, { domain: 'dua.contoh.com' })).accessPort).toBe(8001);
    expect(confStdin('dua.contoh.com')).toContain('listen 80;\n    listen 8001;');
    expect(portOf('dua.contoh.com')).toBe(8001);
    expect(cmds().some((x) => x.includes('ufw allow'))).toBe(true);
    const start = auditFrom(mark).find((x) => x.action === 'autodeploy.start')!;
    expect(JSON.parse(start.meta!)).toMatchObject({ port: 8001 });

    listening = 'LISTEN 0 511 0.0.0.0:8002 0.0.0.0:*\n';
    const tiga = await analyze('port-tiga', laravelSnap());
    expect((await plan(tiga.id, { domain: 'tiga.contoh.com' })).accessPort.port).toBe(8003);
    await call(app, owner, 'POST', url(`/${tiga.id}/discard`), {});
  });

  it('port sendiri dipakai apa adanya; "none" tidak menambah port', async () => {
    clear();
    const a = await analyze('port-custom', {
      files: {},
      markers: ['index.html'],
    });
    expect((await run(a.id, { domain: 'custom.contoh.com', port: 9090 })).accessPort).toBe(9090);
    expect(confStdin('custom.contoh.com')).toContain('listen 9090;');
    expect(portOf('custom.contoh.com')).toBe(9090);

    const b = await analyze('port-tanpa', { files: {}, markers: ['index.html'] });
    expect(
      (await run(b.id, { domain: 'tanpa.contoh.com', port: 'none', makeDefault: false }))
        .accessPort,
    ).toBeNull();
    expect(confStdin('tanpa.contoh.com')).not.toMatch(/listen [1-9]\d{3}/);
  });

  it('port terlarang atau sudah dipakai memblokir rencana dan ditolak sebelum job dibuat', async () => {
    clear();
    ctx.db
      .prepare('UPDATE sites SET listen_port = 9090 WHERE vm_id = ? AND domain = ?')
      .run(vmId, 'custom.contoh.com');
    listening = 'LISTEN 0 128 [::]:7000 [::]:*\n';
    const a = await analyze('port-salah', laravelSnap());
    const bad: [number, RegExp][] = [
      [80, /situs utama/],
      [22, /1024/],
      [70000, /1024/],
      [fake.port, /SSH/],
      [3001, /Node\.js/],
      [3306, /database/],
      [6666, /browser/],
      [9090, /sudah dipakai/],
      [7000, /sudah dipakai/],
    ];
    for (const [port, message] of bad) {
      const p = await plan(a.id, { domain: 'salah.contoh.com', port });
      expect(p.blockers.join(' '), String(port)).toMatch(message);
      reset();
      const r = await call(app, owner, 'POST', url(`/${a.id}/start`), {
        domain: 'salah.contoh.com',
        createDb: false,
        port,
      });
      expect(r.statusCode, String(port)).toBe(409);
      expect(cmds().some((x) => x.includes("'tee'"))).toBe(false);
    }
    const notNumber = await call(app, owner, 'POST', url(`/${a.id}/start`), {
      domain: 'salah.contoh.com',
      port: '8001; rm -rf /',
    });
    expect(notNumber.statusCode).toBe(400);
    await call(app, owner, 'POST', url(`/${a.id}/discard`), {});
  });

  it('aplikasi Node tanpa domain dibuka lewat port: Nginx meneruskan; dihapus bersama proyeknya', async () => {
    clear();
    const { id } = await analyze('port-node', expressSnap());
    expect((await plan(id, {})).accessPort).toMatchObject({ offered: true, port: 8001 });
    expect((await run(id, {})).accessPort).toBe(8001);
    const conf = confStdin('panelvm-app-port-node')!;
    expect(conf).toContain('listen 8001;');
    expect(conf).not.toContain('listen 80;');
    expect(conf).toContain('server_name _;');
    expect(conf).toContain('proxy_set_header Host $http_host;');
    const task = (await call(app, owner, 'GET', `/api/vms/${vmId}/tasks`))
      .json()
      .items.find((t: { name: string }) => t.name === 'port-node');
    expect(task.publicPort).toBe(8001);
    expect(conf).toContain(`proxy_pass http://127.0.0.1:${task.port};`);

    reset();
    const del = await call(app, owner, 'POST', `/api/vms/${vmId}/tasks/${task.id}/delete`, {
      confirm: 'port-node',
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(
      cmds().some(
        (x) => x.includes("'rm'") && x.includes('sites-enabled/panelvm-app-port-node.conf'),
      ),
    ).toBe(true);
  });
});
