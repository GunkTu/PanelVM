import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  archiveKind,
  archiveStem,
  copyName,
  inlineImageType,
  isInside,
  joinRemote,
} from '../src/modules/files/paths.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

// Sistem file tiruan untuk perintah `test`; perintah lain berhasil kecuali dipaksa gagal.
const dirs = new Set<string>(['/var/www', '/var/www/situs', '/srv']);
const files = new Set<string>(['/var/www/a.txt', '/var/www/b.zip', '/var/www/c.tar.gz']);
const execLog: { command: string; stdin: string }[] = [];
let failExit: { re: RegExp; code: number } | null = null;

const fake = await startFakeSsh({
  execLog,
  execExit: (c) => {
    const t = /^'test' '(-[edf])' '(.*)'$/.exec(c);
    if (t) {
      const [, flag, p] = t;
      if (flag === '-d') return dirs.has(p!) ? 0 : 1;
      if (flag === '-f') return files.has(p!) ? 0 : 1;
      return dirs.has(p!) || files.has(p!) ? 0 : 1;
    }
    return failExit?.re.test(c) ? failExit.code : 0;
  },
});
const built = await makeApp();
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';

const url = (p: string) => `/api/vms/${vmId}/files${p}`;
const reset = () => {
  execLog.length = 0;
  failExit = null;
};
const cmds = () => execLog.map((e) => e.command);

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'vm-file',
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

describe('pembantu path', () => {
  it('copyName memberi nama salinan, folder dan file tersembunyi tanpa ekstensi', () => {
    expect(copyName('laporan.txt', 1, false)).toBe('laporan (salinan).txt');
    expect(copyName('laporan.txt', 2, false)).toBe('laporan (salinan 2).txt');
    expect(copyName('arsip.tar.gz', 1, false)).toBe('arsip.tar (salinan).gz');
    expect(copyName('.env', 1, false)).toBe('.env (salinan)');
    expect(copyName('Makefile', 1, false)).toBe('Makefile (salinan)');
    expect(copyName('v1.2', 1, true)).toBe('v1.2 (salinan)');
  });

  it('isInside mencegah menyalin folder ke dalam dirinya sendiri (termasuk awalan serupa)', () => {
    expect(isInside('/var/www', '/var/www')).toBe(true);
    expect(isInside('/var/www', '/var/www/a/b')).toBe(true);
    expect(isInside('/var/www', '/var/www2')).toBe(false);
    expect(isInside('/', '/etc')).toBe(true);
    expect(joinRemote('/', 'a')).toBe('/a');
    expect(joinRemote('/var/www', 'a')).toBe('/var/www/a');
  });

  it('jenis arsip dan nama folder hasil ekstrak', () => {
    for (const [n, k] of [
      ['a.zip', 'zip'],
      ['A.ZIP', 'zip'],
      ['a.tar.gz', 'tar'],
      ['a.tgz', 'tar'],
      ['a.tar.bz2', 'tar'],
      ['a.tar.xz', 'tar'],
      ['a.tar', 'tar'],
      ['a.gz', null],
      ['a.txt', null],
      ['zip', null],
    ] as const)
      expect(archiveKind(n), n).toBe(k);
    expect(archiveStem('situs.tar.gz')).toBe('situs');
    expect(archiveStem('situs.zip')).toBe('situs');
  });

  it('pratinjau gambar hanya untuk jenis aman (tanpa SVG/HTML)', () => {
    expect(inlineImageType('a.PNG')).toBe('image/png');
    expect(inlineImageType('a.jpeg')).toBe('image/jpeg');
    expect(inlineImageType('a.svg')).toBeNull();
    expect(inlineImageType('a.html')).toBeNull();
    expect(inlineImageType('png')).toBeNull();
  });
});

describe('otorisasi', () => {
  it('tanpa login 401, client lain 404 untuk endpoint baru', async () => {
    for (const [m, p, body] of [
      ['POST', '/paste', { items: ['/var/www/a.txt'], destDir: '/srv', mode: 'copy' }],
      ['POST', '/extract', { path: '/var/www/b.zip', destDir: '/var/www' }],
      ['POST', '/upload-url', { url: 'https://example.com/a.zip', dir: '/srv', filename: 'a.zip' }],
      ['GET', '/log', undefined],
    ] as const) {
      reset();
      expect((await call(app, null, m, url(p), body)).statusCode, `${m} ${p}`).toBe(401);
      expect((await call(app, other, m, url(p), body)).statusCode, `${m} ${p}`).toBe(404);
      expect(execLog).toHaveLength(0);
    }
  });
});

describe('salin dan pindah', () => {
  const paste = (body: Record<string, unknown>, c: Client = owner) =>
    call(app, c, 'POST', url('/paste'), body);

  it('salin file ke folder lain memakai cp -a', async () => {
    reset();
    const r = await paste({ items: ['/var/www/a.txt'], destDir: '/srv', mode: 'copy' });
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toEqual([{ from: '/var/www/a.txt', to: '/srv/a.txt' }]);
    expect(cmds().some((c) => c === "'cp' '-a' '--' '/var/www/a.txt' '/srv/a.txt'")).toBe(true);
  });

  it('salin ke folder yang sama membuat "(salinan)" dan melewati nama yang sudah dipakai', async () => {
    reset();
    files.add('/var/www/a (salinan).txt');
    const r = await paste({ items: ['/var/www/a.txt'], destDir: '/var/www', mode: 'copy' });
    expect(r.json().items[0].to).toBe('/var/www/a (salinan 2).txt');
    files.delete('/var/www/a (salinan).txt');
  });

  it('pindah: berhasil memakai mv; bentrok nama ditolak 409; folder yang sama ditolak', async () => {
    reset();
    const ok = await paste({ items: ['/var/www/a.txt'], destDir: '/srv', mode: 'move' });
    expect(ok.statusCode).toBe(200);
    expect(cmds().some((c) => c === "'mv' '--' '/var/www/a.txt' '/srv/a.txt'")).toBe(true);

    files.add('/srv/a.txt');
    const clash = await paste({ items: ['/var/www/a.txt'], destDir: '/srv', mode: 'move' });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error).toBe('exists');
    files.delete('/srv/a.txt');

    const same = await paste({ items: ['/var/www/a.txt'], destDir: '/var/www', mode: 'move' });
    expect(same.statusCode).toBe(400);
    expect(same.json().error).toBe('same_dir');
  });

  it('bentrok nama: lewati, timpa, atau simpan keduanya', async () => {
    reset();
    files.add('/srv/a.txt');
    files.add('/var/www/z.txt');

    // lewati: tidak ada cp/mv untuk item yang bentrok, item lain tetap diproses
    const skip = await paste({
      items: ['/var/www/a.txt', '/var/www/z.txt'],
      destDir: '/srv',
      mode: 'copy',
      conflict: 'skip',
    });
    expect(skip.statusCode).toBe(200);
    expect(skip.json().skipped).toBe(1);
    expect(skip.json().items).toEqual([{ from: '/var/www/z.txt', to: '/srv/z.txt' }]);
    expect(cmds().some((c) => c.includes("'/srv/a.txt'") && c.includes("'cp'"))).toBe(false);

    // timpa: salin memakai --remove-destination, pindah memakai mv -f, nama tujuan tetap
    reset();
    const rep = await paste({
      items: ['/var/www/a.txt'],
      destDir: '/srv',
      mode: 'copy',
      conflict: 'replace',
    });
    expect(rep.json().items).toEqual([{ from: '/var/www/a.txt', to: '/srv/a.txt' }]);
    expect(
      cmds().some(
        (c) => c === "'cp' '-a' '--remove-destination' '--' '/var/www/a.txt' '/srv/a.txt'",
      ),
    ).toBe(true);
    reset();
    await paste({ items: ['/var/www/a.txt'], destDir: '/srv', mode: 'move', conflict: 'replace' });
    expect(cmds().some((c) => c === "'mv' '-f' '--' '/var/www/a.txt' '/srv/a.txt'")).toBe(true);

    // simpan keduanya: pindah pun diberi nama "(salinan)" alih-alih ditolak
    reset();
    const both = await paste({
      items: ['/var/www/a.txt'],
      destDir: '/srv',
      mode: 'move',
      conflict: 'rename',
    });
    expect(both.statusCode).toBe(200);
    expect(both.json().items[0].to).toBe('/srv/a (salinan).txt');

    // folder tidak boleh ditimpa
    dirs.add('/srv/situs');
    reset();
    const dir = await paste({
      items: ['/var/www/situs'],
      destDir: '/srv',
      mode: 'copy',
      conflict: 'replace',
    });
    expect(dir.statusCode).toBe(409);
    expect(dir.json().error).toBe('replace_dir');
    expect(cmds().some((c) => c.includes("'cp'") || c.includes("'mv'"))).toBe(false);

    // kebijakan di luar daftar ditolak
    const bad = await paste({
      items: ['/var/www/a.txt'],
      destDir: '/srv',
      mode: 'copy',
      conflict: 'hapus-semua',
    });
    expect(bad.statusCode).toBe(400);

    dirs.delete('/srv/situs');
    files.delete('/srv/a.txt');
    files.delete('/var/www/z.txt');
  });

  it('folder tidak bisa dimasukkan ke dirinya sendiri; folder sistem dan tujuan tak ada ditolak', async () => {
    reset();
    const self = await paste({
      items: ['/var/www/situs'],
      destDir: '/var/www/situs',
      mode: 'copy',
    });
    expect(self.json().error).toBe('into_self');
    expect((await paste({ items: ['/etc'], destDir: '/srv', mode: 'move' })).json().error).toBe(
      'protected_path',
    );
    expect(
      (await paste({ items: ['/var/www/a.txt'], destDir: '/tidak/ada', mode: 'copy' })).json()
        .error,
    ).toBe('no_such_dir');
    expect(
      (await paste({ items: ['/var/www/hilang.txt'], destDir: '/srv', mode: 'copy' })).json().error,
    ).toBe('no_such_file');
    expect(execLog.some((e) => e.command.includes("'cp'") || e.command.includes("'mv'"))).toBe(
      false,
    );
  });

  it('masukan berbahaya ditolak sebelum menyentuh VM', async () => {
    reset();
    for (const body of [
      { items: [], destDir: '/srv', mode: 'copy' },
      { items: ['relatif/a'], destDir: '/srv', mode: 'copy' },
      { items: ['/var/www/a.txt'], destDir: '/srv', mode: 'hapus' },
      { items: ['/var/www/a\0.txt'], destDir: '/srv', mode: 'copy' },
      {
        items: Array.from({ length: 201 }, (_, i) => `/var/www/f${i}`),
        destDir: '/srv',
        mode: 'copy',
      },
    ])
      expect((await paste(body)).statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect(execLog).toHaveLength(0);
  });

  it('nama dengan karakter shell tidak diinterpretasikan (di-quote sebagai argumen)', async () => {
    reset();
    files.add('/var/www/a;id.txt');
    const r = await paste({ items: ['/var/www/a;id.txt'], destDir: '/srv', mode: 'copy' });
    expect(r.statusCode).toBe(200);
    expect(cmds().some((c) => c === "'cp' '-a' '--' '/var/www/a;id.txt' '/srv/a;id.txt'")).toBe(
      true,
    );
    files.delete('/var/www/a;id.txt');
  });
});

describe('ekstrak', () => {
  const extract = (body: Record<string, unknown>) =>
    call(app, owner, 'POST', url('/extract'), body);

  it('zip: bawaan tidak menimpa (-n); timpa memakai -o', async () => {
    reset();
    expect((await extract({ path: '/var/www/b.zip', destDir: '/var/www' })).statusCode).toBe(200);
    expect(
      cmds().some((c) => c.includes("'unzip' '-n' '-q' '/var/www/b.zip' '-d' '/var/www'")),
    ).toBe(true);
    reset();
    await extract({ path: '/var/www/b.zip', destDir: '/var/www', overwrite: true });
    expect(cmds().some((c) => c.includes("'unzip' '-o'"))).toBe(true);
  });

  it('tar: tanpa memulihkan pemilik dan melewati file yang ada secara bawaan', async () => {
    reset();
    await extract({ path: '/var/www/c.tar.gz', destDir: '/var/www' });
    const tar = cmds().find((c) => c.includes("'tar'"))!;
    expect(tar).toContain("'--no-same-owner'");
    expect(tar).toContain("'--skip-old-files'");
    reset();
    await extract({ path: '/var/www/c.tar.gz', destDir: '/var/www', overwrite: true });
    expect(cmds().find((c) => c.includes("'tar'"))).not.toContain('--skip-old-files');
  });

  it('ke folder baru bernama arsip, dengan akhiran -2 bila sudah ada', async () => {
    reset();
    const r1 = await extract({ path: '/var/www/b.zip', destDir: '/var/www', intoFolder: true });
    expect(r1.json().destDir).toBe('/var/www/b');
    dirs.add('/var/www/b');
    const r2 = await extract({ path: '/var/www/b.zip', destDir: '/var/www', intoFolder: true });
    expect(r2.json().destDir).toBe('/var/www/b-2');
    dirs.delete('/var/www/b');
  });

  it('zip: peringatan unzip (kode 1) tetap berhasil, format asing tetap ditolak', async () => {
    reset();
    failExit = { re: /'unzip'/, code: 1 };
    expect((await extract({ path: '/var/www/b.zip', destDir: '/var/www' })).statusCode).toBe(200);
    failExit = { re: /'unzip'/, code: 81 };
    const r = await extract({ path: '/var/www/b.zip', destDir: '/var/www' });
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toMatch(/tidak didukung/);
  });

  it('format tidak didukung, arsip tidak ada, dan unzip belum terpasang dijelaskan', async () => {
    reset();
    expect((await extract({ path: '/var/www/x.rar', destDir: '/var/www' })).json().error).toBe(
      'bad_archive',
    );
    expect((await extract({ path: '/var/www/ghaib.zip', destDir: '/var/www' })).statusCode).toBe(
      404,
    );
    failExit = { re: /'unzip'/, code: 127 };
    const r = await extract({ path: '/var/www/b.zip', destDir: '/var/www' });
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toMatch(/menu Aplikasi/);
  });
});

describe('unggah dari URL', () => {
  const up = (body: Record<string, unknown>) => call(app, owner, 'POST', url('/upload-url'), body);

  it('URL tidak aman atau nama file tidak valid ditolak sebelum menyentuh VM', async () => {
    reset();
    for (const bad of [
      { url: 'http://example.com/a.zip' },
      { url: 'https://user:pw@example.com/a.zip' },
      { url: 'https://example.com/a b.zip' },
      { url: 'https://drive.google.com/drive/folders/abc' },
      { filename: '../x' },
      { filename: 'a/b' },
      { filename: '' },
      { dir: 'relatif' },
    ]) {
      const r = await up({
        url: 'https://example.com/a.zip',
        dir: '/srv',
        filename: 'a.zip',
        ...bad,
      });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(execLog).toHaveLength(0);
  });

  it('nama sudah ada ditolak kecuali timpa; folder tujuan tidak ada ditolak', async () => {
    reset();
    files.add('/srv/a.zip');
    const dup = await up({ url: 'https://example.com/a.zip', dir: '/srv', filename: 'a.zip' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('exists');
    files.delete('/srv/a.zip');
    const nodir = await up({ url: 'https://example.com/a.zip', dir: '/hilang', filename: 'a.zip' });
    expect(nodir.statusCode).toBe(404);
  });

  it('job mengunduh ke berkas sementara lalu memindahkannya; audit hanya mencatat host', async () => {
    reset();
    const r = await up({
      url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing',
      dir: '/srv',
      filename: 'data.zip',
    });
    expect(r.statusCode).toBe(200);
    const jobId = r.json().id as string;
    for (let i = 0; i < 200; i++) {
      const j = (await call(app, owner, 'GET', `/api/vms/${vmId}/jobs/${jobId}`)).json();
      if (j.status !== 'running') {
        expect(j.status).toBe('succeeded');
        break;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    const c = cmds();
    const dl = c.findIndex((x) => x.includes('curl') && x.includes('drive.usercontent.google.com'));
    const mv = c.findIndex((x) => x.includes("'mv' '-f'") && x.includes("'/srv/data.zip'"));
    expect(dl).toBeGreaterThan(-1);
    expect(mv).toBeGreaterThan(dl);
    expect(c[dl]).toMatch(/\/srv\/\.data\.zip\.panel-[0-9a-f]{12}/);
    const audit = JSON.stringify(
      ctx.db.prepare("SELECT target, meta FROM audit_logs WHERE action = 'files.upload_url'").all(),
    );
    expect(audit).toContain('drive.google.com');
    expect(audit).not.toContain('1AbCdEfGhIjKlMnOp');
  });
});

describe('log operasi', () => {
  it('menampilkan aksi file di VM ini, terbaru dulu, tanpa isi file', async () => {
    const r = await call(app, owner, 'GET', url('/log?limit=20'));
    expect(r.statusCode).toBe(200);
    const items = r.json().items as {
      user: string;
      action: string;
      target: string | null;
      result: string;
    }[];
    expect(items.length).toBeGreaterThan(3);
    expect(items[0]!.user).toBe('pemilik@contoh.com');
    const actions = new Set(items.map((i) => i.action));
    expect(actions.has('copy')).toBe(true);
    expect(actions.has('move')).toBe(true);
    expect(actions.has('extract')).toBe(true);
    expect(actions.has('upload_url')).toBe(true);
    expect(items.every((i) => !i.action.startsWith('files.'))).toBe(true);
    expect((await call(app, owner, 'GET', url('/log?limit=0'))).statusCode).toBe(400);
    expect((await call(app, owner, 'GET', url('/log?limit=999'))).statusCode).toBe(400);
  });

  it('log VM lain tidak ikut tampil', async () => {
    const other2 = (
      await call(app, admin, 'POST', '/api/vms', {
        name: 'vm-lain',
        host: '127.0.0.1',
        sshPort: fake.port,
        sshUser: 'root',
      })
    ).json().id as string;
    const r = await call(app, admin, 'GET', `/api/vms/${other2}/files/log`);
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toEqual([]);
  });
});
