import { randomUUID } from 'node:crypto';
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
/** VM yang sudah lengkap (PHP 8.2, Composer, Nginx, Node, MariaDB): pembaruan tidak perlu memasang apa pun. */
const INSTALLED = [
  'nginx',
  'unzip',
  'zip',
  'curl',
  'git',
  'ca-certificates',
  'rsync',
  'mariadb-server',
  'nodejs',
  'npm',
  'python3',
  'python3-venv',
  'python3-pip',
]
  .map((p) => `${p}\tii \t1.0`)
  .join('\n');

interface Snap {
  files: Record<string, string>;
  markers: string[];
  wsgi?: string[];
}
let snap: Snap = { files: {}, markers: [] };
let failCommand: RegExp | null = null;
let fullVm = true;
let suggestOut = '';
let envDiffOut = '';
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
  execExit: (c) => (failCommand?.test(c) ? 1 : 0),
  execOut: (c) => {
    if (c.includes("'/etc/os-release'")) return DEBIAN;
    if (c.includes("'ls' '-A'")) return 'a\nb\n';
    if (c.includes("'apt-cache' 'policy'")) return POLICY;
    if (c.includes("'apt-cache' 'search'") && c.includes('php'))
      return 'php8.2-fpm - server-side scripting\n';
    if (fullVm) {
      if (c.includes("'dpkg-query'") && c.includes("'nginx' 'apache2'")) return INSTALLED;
      if (c.includes("'dpkg-query'") && c.includes("'php*-fpm'")) return 'php8.2-fpm\tii \t8.2.7\n';
      if (c.includes('composer --version')) return 'Composer version 2.7.1 2024-02-09\n';
      if (c.includes("'php8.2' '-m'"))
        return '[PHP Modules]\nctype\ncurl\ndom\nmbstring\nopenssl\npdo_mysql\ntokenizer\nxml\n';
      if (c.includes("'node' '--version'")) return 'v18.19.0\n';
      if (c.includes("'python3' '--version'")) return 'Python 3.11.2\n';
    }
    if (c.includes('find . -maxdepth 4')) return suggestOut;
    if (c.includes('NR == FNR')) return envDiffOut;
    if (c.includes('"$t:LS"')) {
      const token = /'([0-9a-f]{16})'$/.exec(c)?.[1];
      if (token) return snapshotOut(token);
    }
    return '';
  },
});

const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
let otherVmId = '';
let ownerId = '';
const url = (p = '', vm = vmId) => `/api/vms/${vm}/autodeploy${p}`;
const cmds = () => execLog.map((e) => e.command);
const reset = () => {
  execLog.length = 0;
  failCommand = null;
  fullVm = true;
  suggestOut = '';
  envDiffOut = '';
};

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  ownerId = ownerU.row.id;
  ctx.db.prepare('UPDATE users SET max_sites = 100 WHERE id = ?').run(ownerId);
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
  vmId = await mk('vm-update', ownerU.row.id);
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

const addSite = (
  vm: string,
  domain: string,
  kind: 'laravel' | 'php' | 'static',
  o: { php?: string | null; docRoot?: string | null; gitUrl?: string | null; keep?: string[] } = {},
): string => {
  const id = randomUUID();
  ctx.db
    .prepare(
      'INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, web_server, doc_root, is_default, created_at, git_url, git_branch, keep_paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
    )
    .run(
      id,
      vm,
      domain,
      kind,
      o.php === undefined ? (kind === 'static' ? null : '8.2') : o.php,
      `/var/www/${domain}`,
      'nginx',
      o.docRoot ?? null,
      Date.now(),
      o.gitUrl ?? null,
      o.gitUrl ? 'main' : null,
      o.keep ? JSON.stringify(o.keep) : null,
    );
  return id;
};
let nextPort = 3100;
const addApp = (
  vm: string,
  name: string,
  runtime: 'node' | 'python' | 'other',
  o: { domain?: string | null; setup?: string[]; gitUrl?: string | null; command?: string } = {},
): string => {
  const id = randomUUID();
  const domain = o.domain === undefined ? `${name}.contoh.com` : o.domain;
  ctx.db
    .prepare(
      'INSERT INTO vm_tasks (id, vm_id, kind, name, domain, runtime, workdir, command, install_cmd, port, git_url, git_branch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      vm,
      'app',
      name,
      domain,
      runtime,
      `/var/www/${domain ?? name}`,
      o.command ?? 'node server.js',
      JSON.stringify(o.setup ?? ['npm ci --no-audit --no-fund']),
      nextPort++,
      o.gitUrl ?? null,
      o.gitUrl ? 'main' : null,
      Date.now(),
    );
  return id;
};
const siteRow = (id: string) =>
  ctx.db.prepare('SELECT * FROM sites WHERE id = ?').get(id) as Record<string, unknown>;
const taskRow = (id: string) =>
  ctx.db.prepare('SELECT * FROM vm_tasks WHERE id = ?').get(id) as Record<string, unknown>;

const laravelSnap = (): Snap => ({
  files: {
    'composer.json': JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }),
    '.env.example': 'APP_NAME=Laravel\nAPP_ENV=local\nDB_CONNECTION=mysql\nDB_PASSWORD=\n',
  },
  markers: ['artisan', 'composer.lock'],
});
const phpSnap = (): Snap => ({ files: {}, markers: ['index.php'] });
const staticSnap = (): Snap => ({ files: {}, markers: ['index.html'] });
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

/** Mulai sesi pembaruan dari Git untuk satu proyek dan tunggu analisisnya selesai. */
async function beginUpdate(
  ref: string,
  s: Snap,
  body: Record<string, unknown> = { url: GIT, branch: 'main' },
  c: Client = owner,
  vm = vmId,
) {
  snap = s;
  const r = await call(app, c, 'POST', url(`/projects/${ref}/git`, vm), body);
  expect(r.statusCode, r.body).toBe(200);
  const job = await done(c, vm, r.json().job.id);
  expect(job.status, job.log).toBe('succeeded');
  const sid = r.json().session.id as string;
  const session = (await call(app, c, 'GET', url(`/${sid}`, vm))).json().session;
  return { id: sid, session, started: r.json() };
}
const plan = async (id: string, body: Record<string, unknown> = {}, c: Client = owner) =>
  call(app, c, 'POST', url(`/${id}/update-plan`), body);
const start = async (id: string, body: Record<string, unknown> = {}, c: Client = owner) =>
  call(app, c, 'POST', url(`/${id}/update-start`), body);

const auditMark = () =>
  (ctx.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_logs').get() as { m: number }).m;
const auditFrom = (since: number) =>
  ctx.db
    .prepare('SELECT action, target, result, meta FROM audit_logs WHERE id > ? ORDER BY id')
    .all(since) as { action: string; target: string; result: string; meta: string | null }[];

describe('daftar proyek', () => {
  it('memuat situs dan aplikasi VM ini saja, tanpa data internal; sumber Git, jalur, dan .env ikut', async () => {
    reset();
    const lar = addSite(vmId, 'daftar.contoh.com', 'laravel', {
      gitUrl: GIT,
      keep: ['koneksi.php'],
    });
    const sta = addSite(vmId, 'statis.contoh.com', 'static');
    const nod = addApp(vmId, 'daftar-app', 'node', { gitUrl: GIT });
    addApp(vmId, 'lainnya', 'other');
    ctx.db
      .prepare(
        "INSERT INTO vm_tasks (id, vm_id, kind, name, workdir, command, created_at) VALUES (?, ?, 'cron', 'jadwal', '/var/www/x', 'ls', ?)",
      )
      .run(randomUUID(), vmId, Date.now());
    addSite(otherVmId, 'milik-lain.contoh.com', 'laravel');

    const r = await call(app, owner, 'GET', url('/projects'));
    expect(r.statusCode).toBe(200);
    const items = r.json().items as {
      ref: string;
      kind: string;
      family: string;
      label: string;
      name: string;
      path: string;
      envPath: string | null;
      git: { url: string; branch: string } | null;
      keep: string[];
    }[];
    const names = items.map((i) => i.name);
    expect(names).toEqual(
      expect.arrayContaining(['daftar.contoh.com', 'statis.contoh.com', 'daftar-app']),
    );
    expect(names).not.toContain('milik-lain.contoh.com');
    expect(names).not.toContain('jadwal'); // cron bukan proyek yang bisa diperbarui
    expect(names).not.toContain('lainnya'); // runtime "other" tidak didukung
    const l = items.find((i) => i.ref === `site-${lar}`)!;
    expect(l).toMatchObject({
      kind: 'site',
      family: 'laravel',
      label: 'Laravel',
      path: '/var/www/daftar.contoh.com',
      envPath: '/var/www/daftar.contoh.com/.env',
      git: { url: GIT, branch: 'main' },
      keep: ['koneksi.php'],
    });
    expect(items.find((i) => i.ref === `site-${sta}`)!.envPath).toBeNull();
    expect(items.find((i) => i.ref === `app-${nod}`)).toMatchObject({
      kind: 'app',
      family: 'node',
      label: 'Aplikasi Node.js',
    });
    // tidak ada kolom internal/rahasia
    expect(r.body).not.toMatch(/ssh_private|password|token|root_path|install_cmd/i);
  });
});

describe('otorisasi (lintas pengguna)', () => {
  it('pengguna lain tidak bisa melihat, memulai, atau memproses pembaruan proyek orang lain', async () => {
    reset();
    const id = addSite(vmId, 'rahasia.contoh.com', 'laravel');
    const ref = `site-${id}`;
    // VM milik orang lain
    expect((await call(app, other, 'GET', url('/projects'))).statusCode).toBe(404);
    expect(
      (await call(app, other, 'POST', url(`/projects/${ref}/git`), { url: GIT })).statusCode,
    ).toBe(404);
    // VM miliknya sendiri, tetapi proyek ada di VM lain
    expect(
      (await call(app, other, 'POST', url(`/projects/${ref}/git`, otherVmId), { url: GIT }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: url(`/projects/${ref}/upload?filename=a.zip`, otherVmId),
          headers: {
            origin: 'https://panel.contoh.com',
            cookie: other.cookie,
            'x-csrf-token': other.csrf,
            'content-type': 'application/octet-stream',
          },
          payload: Buffer.from('x'),
        })
      ).statusCode,
    ).toBe(404);
    expect(execLog.length).toBe(0);

    // sesi pembaruan milik pemilik tidak bisa disentuh pengguna lain
    const { id: sid } = await beginUpdate(ref, laravelSnap());
    for (const [m, p] of [
      ['GET', ''],
      ['POST', '/update-plan'],
      ['POST', '/update-start'],
      ['POST', '/discard'],
    ] as const) {
      expect((await call(app, other, m, url(`/${sid}${p}`), {})).statusCode, `${m} ${p}`).toBe(404);
      expect(
        (await call(app, other, m, url(`/${sid}${p}`, otherVmId), {})).statusCode,
        `${m} ${p} vm sendiri`,
      ).toBe(404);
    }
    await call(app, owner, 'POST', url(`/${sid}/discard`), {});
  });

  it('referensi proyek tidak valid ditolak (400) dan tanpa login 401', async () => {
    for (const bad of ['x', 'site-1', `site-${randomUUID()}; id`, `task-${randomUUID()}`])
      expect(
        (
          await call(app, owner, 'POST', url(`/projects/${encodeURIComponent(bad)}/git`), {
            url: GIT,
          })
        ).statusCode,
        bad,
      ).toBe(400);
    // uuid benar tetapi tidak ada
    expect(
      (await call(app, owner, 'POST', url(`/projects/site-${randomUUID()}/git`), { url: GIT }))
        .statusCode,
    ).toBe(404);
    expect((await call(app, null, 'GET', url('/projects'))).statusCode).toBe(401);
  });

  it('URL Git berbahaya, branch aneh, dan arsip bukan zip/tar ditolak', async () => {
    const ref = `site-${addSite(vmId, 'validasi.contoh.com', 'laravel')}`;
    for (const bad of [
      'http://github.com/a/b.git',
      'https://user:pw@github.com/a/b.git',
      'https://github.com/a/b;rm -rf /',
      'ssh://git@github.com/a/b.git',
    ])
      expect(
        (await call(app, owner, 'POST', url(`/projects/${ref}/git`), { url: bad })).statusCode,
        bad,
      ).toBe(400);
    expect(
      (await call(app, owner, 'POST', url(`/projects/${ref}/git`), { url: GIT, branch: '-x;id' }))
        .statusCode,
    ).toBe(400);
    // tanpa URL tersimpan dan tanpa URL di permintaan
    const noUrl = await call(app, owner, 'POST', url(`/projects/${ref}/git`), {});
    expect(noUrl.statusCode).toBe(400);
    expect(noUrl.json().error).toBe('git_url_required');
    const exe = await app.inject({
      method: 'POST',
      url: url(`/projects/${ref}/upload?filename=kode.exe`),
      headers: {
        origin: 'https://panel.contoh.com',
        cookie: owner.cookie,
        'x-csrf-token': owner.csrf,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('x'),
    });
    expect(exe.statusCode).toBe(400);
  });

  it('sumber Git tersimpan yang tidak memenuhi syarat ditolak tanpa menjalankan perintah apa pun', async () => {
    reset();
    for (const bad of [
      'git@github.com:acme/api.git',
      'ssh://git@github.com/acme/api.git',
      'http://github.com/acme/api.git',
      'ext::sh -c id',
    ]) {
      const appId = addApp(vmId, 'rusak', 'node', { gitUrl: bad, domain: null });
      const before = execLog.length;
      const r = await call(app, owner, 'POST', url(`/projects/app-${appId}/git`), {});
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().error, bad).toBe('git_url_invalid');
      expect(execLog.length, bad).toBe(before);
      ctx.db.prepare('DELETE FROM vm_tasks WHERE id = ?').run(appId);
    }
    // branch tersimpan yang aneh
    const appId = addApp(vmId, 'rusak2', 'node', { gitUrl: GIT, domain: null });
    ctx.db.prepare('UPDATE vm_tasks SET git_branch = ? WHERE id = ?').run('-x;id', appId);
    const r = await call(app, owner, 'POST', url(`/projects/app-${appId}/git`), {});
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('git_url_invalid');
  });

  it('sesi deploy baru tidak bisa dipakai di rute pembaruan, dan sebaliknya', async () => {
    reset();
    snap = laravelSnap();
    const fresh = await call(app, owner, 'POST', url('/git'), {
      name: 'baru-saja',
      url: GIT,
      branch: 'main',
    });
    await done(owner, vmId, fresh.json().job.id);
    const fid = fresh.json().session.id as string;
    for (const p of ['/update-plan', '/update-start']) {
      const r = await call(app, owner, 'POST', url(`/${fid}${p}`), {});
      expect(r.statusCode, p).toBe(409);
      expect(r.json().error).toBe('wrong_flow');
    }
    await call(app, owner, 'POST', url(`/${fid}/discard`), {});

    const ref = `site-${addSite(vmId, 'pisah.contoh.com', 'laravel')}`;
    const { id } = await beginUpdate(ref, laravelSnap());
    for (const p of ['/plan', '/start']) {
      const r = await call(app, owner, 'POST', url(`/${id}${p}`), { domain: 'x.contoh.com' });
      expect(r.statusCode, p).toBe(409);
      expect(r.json().error).toBe('wrong_flow');
    }
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('perbarui situs Laravel', () => {
  it('analisis, rencana, lalu pembaruan: berkas dilindungi, tanpa pasang ulang apa pun, data tercatat', async () => {
    reset();
    suggestOut = 'koneksi.php\nincludes/config.php\n../bahaya\n';
    envDiffOut = 'NEW_FEATURE\nOTHER_KEY\n';
    const a = auditMark();
    const siteId = addSite(vmId, 'blog.contoh.com', 'laravel', { keep: ['data.json'] });
    const ref = `site-${siteId}`;
    const { id, session, started } = await beginUpdate(ref, laravelSnap());
    expect(session.status).toBe('ready');
    expect(session.target).toEqual({
      ref,
      kind: 'site',
      name: 'blog.contoh.com',
      label: 'Laravel',
      path: '/var/www/blog.contoh.com',
      envPath: '/var/www/blog.contoh.com/.env',
    });
    expect(started.session.target.name).toBe('blog.contoh.com');
    const c1 = cmds();
    expect(c1.some((x) => x.includes("'git' 'clone' '--depth' '1' '--branch' 'main'"))).toBe(true);
    const an = auditFrom(a).find((r) => r.action === 'autodeploy.update_analyze')!;
    expect(an.target).toBe('blog.contoh.com');
    expect(an.meta).toContain('github.com');
    expect(an.meta).not.toContain('acme');

    // Rencana (pertama): berkas tersimpan + saran yang valid; jalur berbahaya dari keluaran skrip dibuang
    const p = (await plan(id)).json();
    expect(p.plan.blockers).toEqual([]);
    expect(p.plan.chosen).toMatchObject({ phpVersion: '8.2', migrate: true, optimize: true });
    expect(p.keep.saved).toEqual(['data.json']);
    expect(p.keep.suggested.sort()).toEqual(['includes/config.php', 'koneksi.php']);
    expect(p.keep.chosen.sort()).toEqual(['data.json', 'includes/config.php', 'koneksi.php']);
    expect(p.keep.protected).toEqual(expect.arrayContaining(['.env', 'storage/']));
    expect(p.envMissing).toEqual(['NEW_FEATURE', 'OTHER_KEY']);
    expect(p.plan.steps.join(' ')).toMatch(/mode pemeliharaan/);
    expect(p.plan.steps.join(' ')).toMatch(/3 berkas pilihan Anda/);
    expect(p.plan.deps.map((d: { id: string }) => d.id)).not.toContain('nginx');
    expect(JSON.stringify(p)).not.toMatch(/DB_PASSWORD|sangat|rahasia/);

    // Mulai: hanya yang dipilih pengguna yang dilindungi
    execLog.length = 0;
    const s = await start(id, { keep: ['koneksi.php', 'data.json'] });
    expect(s.statusCode, s.body).toBe(200);
    expect(s.json().session.status).toBe('deploying');
    const job = await done(owner, vmId, s.json().job.id);
    expect(job.status, job.log).toBe('succeeded');
    const c = cmds();
    const at = (re: RegExp) => c.findIndex((x) => re.test(x));
    expect(at(/artisan' 'down|artisan down/)).toBeGreaterThanOrEqual(0);
    expect(at(/tar -C/)).toBeGreaterThan(at(/artisan down/));
    const sync = c.find((x) => x.includes('tar -C'))!;
    for (const ex of ['./.env', './storage', './public/storage', './koneksi.php', './data.json'])
      expect(sync, ex).toContain(`'--exclude=${ex}'`);
    expect(sync).not.toContain('includes/config.php'); // tidak dipilih -> boleh ditimpa
    expect(at(/--optimize-autoloader/)).toBeGreaterThan(at(/tar -C/));
    expect(at(/optimize:clear/)).toBeLessThan(at(/'migrate' '--force'/));
    expect(at(/artisan up|"php\$1" artisan up/)).toBeGreaterThan(at(/'optimize'$/));
    // tidak menyentuh web server, domain, database, atau menghapus folder situs
    expect(c.some((x) => /sites-available|sites-enabled|a2enmod|nginx -t/.test(x))).toBe(false);
    expect(c.some((x) => /'rm' '-rf' '--' '\/var\/www\/blog\.contoh\.com'/.test(x))).toBe(false);
    expect(
      c.some((x) => /CREATE DATABASE|apt-get|'mysql' '-|'mysqldump'|'mariadb' '-/i.test(x)),
    ).toBe(false);
    expect(c.some((x) => /'rm' '-rf' '--' '\/var\/www\/\.panel-autodeploy-/.test(x))).toBe(true);

    // Tercatat: berkas dilindungi, sumber Git, waktu pembaruan; sesi selesai
    const row = siteRow(siteId);
    expect(JSON.parse(row.keep_paths as string)).toEqual(['koneksi.php', 'data.json']);
    expect(row.git_url).toBe(GIT);
    expect(row.git_branch).toBe('main');
    expect(typeof row.updated_at).toBe('number');
    const fin = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(fin.status).toBe('done');
    expect(fin.result).toMatchObject({ kind: 'site', name: 'blog.contoh.com' });
    const rows = auditFrom(a);
    expect(rows.find((r) => r.action === 'autodeploy.update_start')!.meta).toContain('"kept":2');
    const upd = rows.find((r) => r.action === 'autodeploy.update')!;
    expect(upd.result).toBe('ok');
    expect(upd.target).toBe('blog.contoh.com');
    expect(rows.map((r) => r.meta ?? '').join(' ')).not.toMatch(/koneksi|data\.json|NEW_FEATURE/);
    // sesi yang selesai tidak bisa dipakai lagi; daftar proyek memuat waktu pembaruan terbaru
    expect((await start(id)).statusCode).toBe(409);
    const list = (await call(app, owner, 'GET', url('/projects'))).json().items as {
      ref: string;
      updatedAt: number | null;
      keep: string[];
    }[];
    expect(list.find((i) => i.ref === ref)!.updatedAt).toBeGreaterThan(0);
    expect(list.find((i) => i.ref === ref)!.keep).toEqual(['koneksi.php', 'data.json']);
  });

  it('berkas yang dilindungi tersimpan dipakai lagi sebagai bawaan pembaruan berikutnya', async () => {
    reset();
    const siteId = addSite(vmId, 'ulang.contoh.com', 'laravel', { keep: ['koneksi.php'] });
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    const p = (await plan(id)).json();
    expect(p.keep.chosen).toEqual(['koneksi.php']);
    expect(p.keep.suggested).toEqual([]);
    // pengguna mengosongkan daftar: dihormati
    const none = (await plan(id, { keep: [] })).json();
    expect(none.keep.chosen).toEqual([]);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('jalur lindungi yang tidak valid menghalangi (rencana dan mulai), tanpa perintah dijalankan', async () => {
    reset();
    const siteId = addSite(vmId, 'invalid.contoh.com', 'laravel');
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    const p = (await plan(id, { keep: ['../etc/passwd', 'a;rm -rf /', '*.php'] })).json();
    expect(p.plan.blockers.join(' ')).toMatch(/Jalur yang dilindungi tidak valid/);
    execLog.length = 0;
    const s = await start(id, { keep: ['$(id)'] });
    expect(s.statusCode).toBe(409);
    expect(s.json().error).toBe('plan_blocked');
    expect(ctx.jobs.hasRunning(vmId)).toBe(false);
    expect(cmds().some((x) => x.includes('tar -C'))).toBe(false);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('jenis source tidak cocok dengan proyek: penjelasan jelas dan tidak ada yang tertimpa', async () => {
    reset();
    const siteId = addSite(vmId, 'salah.contoh.com', 'laravel');
    const { id } = await beginUpdate(`site-${siteId}`, expressSnap());
    const p = (await plan(id)).json();
    expect(p.plan.blockers.join(' ')).toMatch(
      /terdeteksi sebagai .*salah\.contoh\.com adalah proyek Laravel/,
    );
    execLog.length = 0;
    const s = await start(id);
    expect(s.statusCode).toBe(409);
    expect(s.json().message).toMatch(/Pembaruan belum bisa dimulai/);
    expect(cmds().some((x) => x.includes('tar -C'))).toBe(false);
    expect(siteRow(siteId).updated_at).toBeNull();
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('versi PHP situs lebih lama dari yang dibutuhkan source baru: ditahan dengan petunjuk', async () => {
    reset();
    const siteId = addSite(vmId, 'lama.contoh.com', 'laravel', { php: '8.1' });
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    const p = (await plan(id)).json();
    expect(p.plan.blockers.join(' ')).toMatch(/memakai PHP 8\.1/);
    expect((await start(id)).statusCode).toBe(409);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('gagal di tengah: mode pemeliharaan dimatikan lagi, tidak ada yang dicatat, dan sesi bisa dicoba ulang', async () => {
    reset();
    const a = auditMark();
    const siteId = addSite(vmId, 'gagal.contoh.com', 'laravel');
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    execLog.length = 0;
    failCommand = /--optimize-autoloader/;
    const s = await start(id);
    expect(s.statusCode).toBe(200);
    const job = await done(owner, vmId, s.json().job.id);
    expect(job.status).toBe('failed');
    const c = cmds();
    const failedAt = c.findIndex((x) => /--optimize-autoloader/.test(x));
    expect(c.slice(failedAt + 1).some((x) => /artisan up/.test(x))).toBe(true);
    expect(c.some((x) => /'rm' '-rf' '--' '\/var\/www\/\.panel-autodeploy-/.test(x))).toBe(false);
    const sess = (await call(app, owner, 'GET', url(`/${id}`))).json().session;
    expect(sess.status).toBe('ready');
    expect(sess.error).toMatch(/Langkah .* gagal|gagal/i);
    expect(siteRow(siteId).updated_at).toBeNull();
    expect(auditFrom(a).find((r) => r.action === 'autodeploy.update')!.result).toBe('fail');

    // coba ulang pada sesi yang sama setelah masalahnya hilang
    failCommand = null;
    const again = await start(id);
    expect(again.statusCode, again.body).toBe(200);
    expect((await done(owner, vmId, again.json().job.id)).status).toBe('succeeded');
    expect(siteRow(siteId).updated_at).not.toBeNull();
    expect((await call(app, owner, 'GET', url(`/${id}`))).json().session.status).toBe('done');
  });

  it('folder proyek hilang dari VM: ditahan dengan petunjuk', async () => {
    reset();
    const siteId = addSite(vmId, 'hilang.contoh.com', 'laravel');
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    failCommand = /'test' '-d' '\/var\/www\/hilang\.contoh\.com'/;
    const p = (await plan(id)).json();
    expect(p.plan.blockers.join(' ')).toMatch(/tidak ditemukan di VM/);
    failCommand = null;
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('butuh memasang dependensi baru tanpa modul Aplikasi: ditahan', async () => {
    reset();
    fullVm = false; // VM kosong: PHP/Composer/dll. harus dipasang
    const siteId = addSite(vmId, 'butuhpasang.contoh.com', 'laravel');
    const { id } = await beginUpdate(`site-${siteId}`, laravelSnap());
    const withSoftware = (await plan(id)).json();
    // Pemilik punya modul Aplikasi (bawaan): rencana memasang, tanpa penghalang soal modul
    expect(withSoftware.plan.deps.some((d: { state: string }) => d.state === 'install')).toBe(true);
    expect(withSoftware.plan.blockers.join(' ')).not.toMatch(/modul Aplikasi/);
    const original = (
      ctx.db.prepare('SELECT modules_enabled FROM vms WHERE id = ?').get(vmId) as {
        modules_enabled: string;
      }
    ).modules_enabled;
    ctx.db
      .prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?')
      .run(JSON.stringify({ ...JSON.parse(original), software: false }), vmId);
    let blocked;
    try {
      blocked = (await plan(id)).json();
    } finally {
      ctx.db.prepare('UPDATE vms SET modules_enabled = ? WHERE id = ?').run(original, vmId);
    }
    expect(blocked.plan.blockers.join(' ')).toMatch(/modul Aplikasi tidak aktif/);
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});

describe('perbarui situs PHP biasa dan statis', () => {
  it('PHP biasa: tanpa mode pemeliharaan/artisan; wp-config dan upload dilindungi', async () => {
    reset();
    const siteId = addSite(vmId, 'native.contoh.com', 'php', { docRoot: null });
    const { id } = await beginUpdate(`site-${siteId}`, phpSnap());
    const p = (await plan(id)).json();
    expect(p.plan.blockers).toEqual([]);
    expect(p.plan.chosen.migrate).toBe(false);
    execLog.length = 0;
    const s = await start(id);
    expect((await done(owner, vmId, s.json().job.id)).status).toBe('succeeded');
    const c = cmds();
    expect(c.some((x) => /artisan|pemeliharaan/.test(x))).toBe(false);
    const sync = c.find((x) => x.includes('tar -C'))!;
    expect(sync).toContain("'--exclude=./wp-config.php'");
    expect(sync).toContain("'--exclude=./wp-content/uploads'");
    expect(siteRow(siteId).updated_at).not.toBeNull();
  });

  it('statis: hanya menimpa file; source Laravel untuk situs statis ditolak', async () => {
    reset();
    const siteId = addSite(vmId, 'html.contoh.com', 'static');
    const ok = await beginUpdate(`site-${siteId}`, staticSnap());
    expect((await plan(ok.id)).json().plan.blockers).toEqual([]);
    execLog.length = 0;
    const s = await start(ok.id);
    expect((await done(owner, vmId, s.json().job.id)).status).toBe('succeeded');
    const c = cmds();
    expect(c.some((x) => x.includes('tar -C'))).toBe(true);
    expect(c.some((x) => /artisan|--optimize-autoloader|'systemctl'/.test(x))).toBe(false);

    const bad = await beginUpdate(`site-${siteId}`, laravelSnap());
    expect((await plan(bad.id)).json().plan.blockers.join(' ')).toMatch(/proyek Situs statis/);
    await call(app, owner, 'POST', url(`/${bad.id}/discard`), {});
  });
});

describe('perbarui aplikasi Node.js / Python', () => {
  it('Node dari Git tersimpan: URL terisi otomatis, .git diganti, dependensi dipasang, layanan dimulai ulang', async () => {
    reset();
    envDiffOut = 'SECRET_BARU\n';
    const appId = addApp(vmId, 'tokonode', 'node', { gitUrl: GIT, domain: 'tokonode.contoh.com' });
    const ref = `app-${appId}`;
    // tanpa body: memakai URL dan branch tersimpan
    const { id, session } = await beginUpdate(ref, expressSnap(), {});
    expect(session.source).toEqual({ kind: 'git', url: GIT, branch: 'main' });
    const p = (await plan(id)).json();
    expect(p.plan.blockers).toEqual([]);
    expect(p.plan.setup).toEqual(['npm ci --no-audit --no-fund']);
    expect(p.envMissing).toEqual(['SECRET_BARU']);
    execLog.length = 0;
    const s = await start(id, {});
    expect((await done(owner, vmId, s.json().job.id)).status).toBe('succeeded');
    const c = cmds();
    expect(c.some((x) => x.includes("'rm' '-rf' '--' '/var/www/tokonode.contoh.com/.git'"))).toBe(
      true,
    );
    const sync = c.find((x) => x.includes('tar -C'))!;
    expect(sync).toContain("'--exclude=./.env'");
    expect(sync).toContain("'--exclude=./node_modules'");
    expect(sync).not.toContain("'--exclude=./.git'");
    expect(c.some((x) => x.includes("'npm' 'ci'"))).toBe(true);
    expect(
      c.some((x) => x.includes("'systemctl' 'restart' '--' 'panelvm-app-tokonode.service'")),
    ).toBe(true);
    // domain, port, unit, dan proxy tidak disentuh
    expect(
      c.some((x) =>
        /daemon-reload|'enable'|sites-available|sites-enabled|nginx -t|reload nginx/.test(x),
      ),
    ).toBe(false);
    expect(execLog.some((e) => /\[Service\]|server_name/.test(e.stdin))).toBe(false);
    const row = taskRow(appId);
    expect(row.updated_at).not.toBeNull();
    expect(row.git_url).toBe(GIT);
  });

  it('Node dari arsip: .git lama tidak disentuh, perintah jalan yang berbeda hanya diperingatkan', async () => {
    reset();
    const appId = addApp(vmId, 'kustom', 'node', {
      command: 'node dist/main.js',
      setup: ['npm install --no-audit --no-fund', 'npm run build'],
    });
    // sesi pembaruan dari "arsip" dibuat lewat Git di tes (SFTP tidak ada di server SSH palsu): sumber tetap diperlakukan
    // sama; yang dicek di sini adalah rencana dan langkah aplikasi.
    const { id } = await beginUpdate(`app-${appId}`, expressSnap());
    const p = (await plan(id)).json();
    // Source baru tidak punya script build, jadi "npm run build" tersimpan tidak dijalankan.
    expect(p.plan.setup).toEqual(['npm install --no-audit --no-fund']);
    expect(p.plan.warnings.join(' ')).toMatch(
      /Perintah menjalankan yang tersimpan \(node dist\/main\.js\)/,
    );
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });

  it('Python: virtualenv dipastikan ada; source Node untuk aplikasi Python ditolak', async () => {
    reset();
    const appId = addApp(vmId, 'pyapp', 'python', {
      command: 'venv/bin/gunicorn --bind 127.0.0.1:{PORT} mysite.wsgi:application',
      setup: ['venv/bin/pip install --no-input --disable-pip-version-check -r requirements.txt'],
    });
    const ok = await beginUpdate(`app-${appId}`, djangoSnap());
    expect((await plan(ok.id)).json().plan.blockers).toEqual([]);
    execLog.length = 0;
    const s = await start(ok.id);
    expect((await done(owner, vmId, s.json().job.id)).status).toBe('succeeded');
    const c = cmds();
    expect(c.some((x) => x.includes('venv/bin/python') && x.includes('python3'))).toBe(true);
    expect(c.some((x) => x.includes("'venv/bin/pip' 'install'"))).toBe(true);

    const bad = await beginUpdate(`app-${appId}`, expressSnap());
    expect((await plan(bad.id)).json().plan.blockers.join(' ')).toMatch(/proyek Aplikasi Python/);
    await call(app, owner, 'POST', url(`/${bad.id}/discard`), {});
  });

  it('layanan systemd proyek tidak ada di VM: ditahan dengan petunjuk', async () => {
    reset();
    const appId = addApp(vmId, 'tanpaunit', 'node');
    const { id } = await beginUpdate(`app-${appId}`, expressSnap());
    failCommand = /'test' '-f' '\/etc\/systemd\/system\/panelvm-app-tanpaunit\.service'/;
    const p = (await plan(id)).json();
    expect(p.plan.blockers.join(' ')).toMatch(/systemd proyek ini tidak ditemukan/);
    failCommand = null;
    await call(app, owner, 'POST', url(`/${id}/discard`), {});
  });
});
