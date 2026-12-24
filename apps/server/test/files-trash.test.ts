import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newTrashId } from '../src/modules/files/trash.js';
import { TRASH_ROOT, restoredName } from '../src/modules/files/paths.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

// ---- Sistem file tiruan di memori: meniru stat/mkdir/mv/tee/cat/rm/du/df/find yang dipakai modul sampah ----
interface Node {
  type: 'file' | 'dir' | 'link';
  size: number;
  dev: number;
}
const MB = 1024 * 1024;
const fsn = new Map<string, Node>();
const texts = new Map<string, string>();
const mtimes = new Map<string, number>();
let freeBytes = 100 * 1024 * MB;
let fail: { re: RegExp; code: number } | null = null;
let lastCode = 0;
const execLog: { command: string; stdin: string }[] = [];

const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
const typeName = { file: 'regular file', dir: 'directory', link: 'symbolic link' } as const;
const argvOf = (c: string) =>
  [...c.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1]!.replaceAll(`'\\''`, `'`));

function ensureDir(p: string, dev?: number): void {
  if (p === '/' || fsn.has(p)) return;
  ensureDir(parentOf(p));
  fsn.set(p, { type: 'dir', size: 4096, dev: dev ?? fsn.get(parentOf(p))?.dev ?? 1 });
  mtimes.set(p, Date.now());
}
function addFile(p: string, size: number, dev?: number, type: 'file' | 'link' = 'file'): void {
  ensureDir(parentOf(p));
  fsn.set(p, { type, size, dev: dev ?? fsn.get(parentOf(p))?.dev ?? 1 });
}
function removeTree(p: string): void {
  for (const k of [...fsn.keys()]) {
    if (!under(k, p)) continue;
    fsn.delete(k);
    texts.delete(k);
    mtimes.delete(k);
  }
}

function sim(argv: string[], stdin: string): { code: number; out: string } {
  const [cmd, ...a] = argv;
  const last = a[a.length - 1] ?? '';
  if (fail?.re.test(argv.join(' '))) return { code: fail.code, out: '' };
  switch (cmd) {
    case 'stat': {
      const n = fsn.get(last);
      if (!n) return { code: 1, out: '' };
      const fmt = a[1];
      if (fmt === '%F') return { code: 0, out: `${typeName[n.type]}\n` };
      if (fmt === '%d') return { code: 0, out: `${n.dev}\n` };
      return { code: 0, out: `${typeName[n.type]}|${n.size}|${n.dev}\n` };
    }
    case 'mkdir': {
      if (a.includes('-p')) ensureDir(last);
      else if (fsn.has(last) || !fsn.has(parentOf(last))) return { code: 1, out: '' };
      else ensureDir(last);
      return { code: 0, out: '' };
    }
    case 'du': {
      let sum = 0;
      for (const [k, n] of fsn) if (under(k, last) && n.type !== 'dir') sum += n.size;
      return { code: 0, out: `${sum}\t${last}\n` };
    }
    case 'df':
      return { code: 0, out: `        Avail\n${freeBytes}\n` };
    case 'tee': {
      addFile(last, stdin.length);
      texts.set(last, stdin);
      mtimes.set(parentOf(last), Date.now());
      return { code: 0, out: stdin };
    }
    case 'cat': {
      const t = texts.get(last);
      return t === undefined ? { code: 1, out: '' } : { code: 0, out: t };
    }
    case 'mv': {
      const src = a[1]!;
      const dest = a[2]!;
      if (!fsn.has(src) || !fsn.has(parentOf(dest)) || fsn.has(dest)) return { code: 1, out: '' };
      const dev = fsn.get(parentOf(dest))!.dev;
      for (const k of [...fsn.keys()].filter((k) => under(k, src))) {
        const nk = dest + k.slice(src.length);
        fsn.set(nk, { ...fsn.get(k)!, dev });
        fsn.delete(k);
        const t = texts.get(k);
        if (t !== undefined) {
          texts.set(nk, t);
          texts.delete(k);
        }
      }
      mtimes.set(parentOf(dest), Date.now());
      return { code: 0, out: '' };
    }
    case 'rm': {
      for (const p of a.slice(a.indexOf('--') + 1)) removeTree(p);
      return { code: 0, out: '' };
    }
    case 'find': {
      if (a.includes('grep')) {
        const lines: string[] = [];
        for (const [k, t] of texts)
          if (new RegExp(`^${TRASH_ROOT}/[^/]+/meta\\.json$`).test(k))
            for (const l of t.split('\n').filter(Boolean)) lines.push(`${k}:${l}`);
        return { code: lines.length ? 0 : 1, out: lines.map((l) => `${l}\n`).join('') };
      }
      const kids = [...fsn.keys()].filter((k) => parentOf(k) === TRASH_ROOT);
      if (a.includes('-print')) {
        const mins = Number(a[a.indexOf('-mmin') + 1]!.replace('+', ''));
        return {
          code: 0,
          out: kids
            .filter((k) => (Date.now() - (mtimes.get(k) ?? Date.now())) / 60_000 > mins)
            .map((k) => `${k}\n`)
            .join(''),
        };
      }
      if (a.includes('rm')) {
        for (const k of kids) removeTree(k);
        return { code: 0, out: '' };
      }
      return { code: 1, out: '' };
    }
    default:
      return { code: 0, out: '' };
  }
}

const fake = await startFakeSsh({
  execLog,
  execOut: (c, stdin) => {
    const r = sim(argvOf(c), stdin);
    lastCode = r.code;
    return r.out;
  },
  execExit: () => lastCode,
});
const built = await makeApp(false, { TRASH_MAX_CROSS_DEVICE_MB: '1', TRASH_RETENTION_DAYS: '30' });
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';

const url = (p: string) => `/api/vms/${vmId}/files${p}`;
const cmds = () => execLog.map((e) => e.command);
const trashDirs = () => [...fsn.keys()].filter((k) => parentOf(k) === TRASH_ROOT);
let auditFrom = 0; // hanya baris audit yang dibuat oleh tes ini
const audit = (like: string) =>
  ctx.db
    .prepare(
      'SELECT action, target, meta FROM audit_logs WHERE id > ? AND action LIKE ? ORDER BY id',
    )
    .all(auditFrom, like) as {
    action: string;
    target: string;
    meta: string | null;
  }[];

const del = (path: string, extra: Record<string, unknown> = {}, c: Client = owner) =>
  call(app, c, 'POST', url('/delete'), { path, ...extra });
const trashed = async (path: string) => {
  const r = await del(path);
  expect(r.statusCode, r.body).toBe(200);
  return r.json().id as string;
};

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'vm-sampah',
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
beforeEach(() => {
  auditFrom = (
    ctx.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_logs').get() as { m: number }
  ).m;
  fsn.clear();
  texts.clear();
  mtimes.clear();
  execLog.length = 0;
  fail = null;
  freeBytes = 100 * 1024 * MB;
  ensureDir('/var/www');
  ensureDir('/srv');
  ensureDir('/mnt/data', 2); // disk lain daripada /var/lib
  addFile('/var/www/a.txt', 120);
  ensureDir('/var/www/situs');
  addFile('/var/www/situs/index.php', 300);
  addFile('/var/www/situs/lib/x.php', 700);
});

describe('pembantu', () => {
  it('nama pemulihan dan id sampah', () => {
    expect(restoredName('laporan.txt', 1, false)).toBe('laporan (dipulihkan).txt');
    expect(restoredName('laporan.txt', 3, false)).toBe('laporan (dipulihkan 3).txt');
    expect(restoredName('v1.2', 1, true)).toBe('v1.2 (dipulihkan)');
    const id = newTrashId(Date.UTC(2026, 11, 24, 10, 20, 30));
    expect(id).toMatch(/^20261224-102030-[0-9a-f]{8}$/);
    expect(newTrashId(0)).not.toBe(newTrashId(0));
  });
});

describe('hapus memindah ke Tempat Sampah', () => {
  it('file dipindah dengan mv (bukan dihapus) dan catatannya ditulis lewat stdin', async () => {
    const r = await del('/var/www/a.txt');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, trashed: true });
    const id = r.json().id as string;
    expect(id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{8}$/);

    expect(fsn.has('/var/www/a.txt')).toBe(false);
    expect(fsn.get(`${TRASH_ROOT}/${id}/data`)).toMatchObject({ type: 'file', size: 120 });
    expect(cmds()).toContain(`'mv' '--' '/var/www/a.txt' '${TRASH_ROOT}/${id}/data'`);
    expect(cmds().some((c) => c.startsWith("'rm'") && c.includes('a.txt'))).toBe(false);
    expect(cmds()).toContain(`'mkdir' '-p' '-m' '700' '--' '${TRASH_ROOT}'`);
    expect(cmds()).toContain(`'mkdir' '-m' '700' '--' '${TRASH_ROOT}/${id}'`);

    const meta = JSON.parse(texts.get(`${TRASH_ROOT}/${id}/meta.json`)!);
    expect(meta).toMatchObject({
      v: 1,
      id,
      originalPath: '/var/www/a.txt',
      name: 'a.txt',
      kind: 'file',
      size: 120,
      by: 'client',
    });
    const writeLog = execLog.find((e) => e.command.startsWith("'tee'"))!;
    expect(writeLog.command).not.toContain('a.txt'); // data dinamis lewat stdin, bukan argumen
  });

  it('admin tercatat sebagai penghapus "admin"; folder dihitung ukurannya dengan du', async () => {
    const r = await del('/var/www/situs', {}, admin);
    expect(r.statusCode).toBe(200);
    const id = r.json().id as string;
    const meta = JSON.parse(texts.get(`${TRASH_ROOT}/${id}/meta.json`)!);
    expect(meta).toMatchObject({ kind: 'dir', size: 1000, by: 'admin', name: 'situs' });
    expect(fsn.has('/var/www/situs')).toBe(false);
    expect(fsn.has(`${TRASH_ROOT}/${id}/data/lib/x.php`)).toBe(true);
  });

  it('file yang tidak ada: 404 dan tidak ada yang dibuat', async () => {
    const r = await del('/var/www/tidak-ada.txt');
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toBe('not_found');
    expect(trashDirs()).toHaveLength(0);
  });

  it('folder sistem dan Tempat Sampah sendiri dilindungi', async () => {
    for (const p of ['/', '/etc', '/var/lib', TRASH_ROOT]) {
      execLog.length = 0;
      const r = await del(p);
      expect(r.statusCode, p).toBe(400);
      expect(r.json().error, p).toBe('protected_path');
      expect(execLog, p).toHaveLength(0);
    }
  });

  it('item di dalam sampah tidak dipindah lagi ke sampah (tidak ada sampah di dalam sampah)', async () => {
    const id = await trashed('/var/www/a.txt');
    execLog.length = 0;
    await del(`${TRASH_ROOT}/${id}/data`); // jalur hapus permanen memakai SFTP (tak ada di server tiruan)
    expect(cmds().some((c) => c.startsWith("'mv'"))).toBe(false);
    expect(trashDirs()).toEqual([`${TRASH_ROOT}/${id}`]);
  });

  it('gagal memindah: item setengah jadi dibersihkan, file asli utuh, pesan jelas', async () => {
    fail = { re: /^mv /, code: 1 };
    const r = await del('/var/www/a.txt');
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('command_failed');
    expect(r.json().message).toMatch(/Hapus permanen/);
    expect(fsn.has('/var/www/a.txt')).toBe(true);
    expect(trashDirs()).toHaveLength(0);
  });

  it('di disk lain: file kecil dipindah, yang melebihi batas atau melebihi ruang ditolak', async () => {
    addFile('/mnt/data/kecil.bin', 1000);
    addFile('/mnt/data/besar.bin', 2 * MB); // batas uji 1 MB
    addFile('/mnt/data/sedang.bin', 600 * 1024);

    expect((await del('/mnt/data/kecil.bin')).statusCode).toBe(200);
    expect(fsn.has('/mnt/data/kecil.bin')).toBe(false);

    const big = await del('/mnt/data/besar.bin');
    expect(big.statusCode).toBe(422);
    expect(big.json().error).toBe('trash_too_big');
    expect(big.json().message).toMatch(/Hapus permanen/);
    expect(fsn.has('/mnt/data/besar.bin')).toBe(true);

    freeBytes = 600 * 1024 + 100 * MB; // sisa ruang kurang dari ukuran + cadangan 512 MB
    const full = await del('/mnt/data/sedang.bin');
    expect(full.statusCode).toBe(422);
    expect(full.json().error).toBe('trash_too_big');
    expect(fsn.has('/mnt/data/sedang.bin')).toBe(true);
  });
});

describe('daftar, pulihkan, hapus selamanya, kosongkan', () => {
  it('daftar menampilkan item terbaru dulu beserta batas simpan', async () => {
    const a = await trashed('/var/www/a.txt');
    await new Promise((r) => setTimeout(r, 5));
    const b = await trashed('/var/www/situs');
    const r = await call(app, owner, 'GET', url('/trash'));
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.retentionDays).toBe(30);
    expect(j.items.map((i: { id: string }) => i.id)).toEqual([b, a]);
    expect(j.items[1]).toMatchObject({
      name: 'a.txt',
      originalPath: '/var/www/a.txt',
      kind: 'file',
      size: 120,
      by: 'client',
    });
    expect(j.items[1].expiresAt - j.items[1].deletedAt).toBe(30 * 86_400_000);
  });

  it('daftar kosong bila sampah belum pernah dipakai', async () => {
    const r = await call(app, owner, 'GET', url('/trash'));
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toEqual([]);
  });

  it('id diambil dari nama folder; catatan rusak atau folder asing dilewati', async () => {
    const good = '20260101-000000-aaaaaaaa';
    const meta = {
      v: 1,
      id: '20990101-000000-ffffffff', // dipalsukan: harus diabaikan
      originalPath: '/srv/x.txt',
      name: 'x.txt',
      kind: 'file',
      size: 1,
      deletedAt: 1_700_000_000_000,
      by: 'client',
    };
    ensureDir(`${TRASH_ROOT}/${good}`);
    texts.set(`${TRASH_ROOT}/${good}/meta.json`, `${JSON.stringify(meta)}\n`);
    ensureDir(`${TRASH_ROOT}/20260102-000000-bbbbbbbb`);
    texts.set(`${TRASH_ROOT}/20260102-000000-bbbbbbbb/meta.json`, 'bukan json\n');
    ensureDir(`${TRASH_ROOT}/sembarang`);
    texts.set(`${TRASH_ROOT}/sembarang/meta.json`, `${JSON.stringify(meta)}\n`);
    freeBytes = 1;
    // deletedAt sudah lama, tetapi kedaluwarsa memakai mtime folder (baru dibuat) sehingga tidak ikut terhapus
    const r = await call(app, owner, 'GET', url('/trash'));
    expect(r.json().items.map((i: { id: string }) => i.id)).toEqual([good]);
  });

  it('pulihkan mengembalikan ke tempat asal dan menghapus catatannya', async () => {
    const id = await trashed('/var/www/situs');
    execLog.length = 0;
    const r = await call(app, owner, 'POST', url('/trash/restore'), { id });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, path: '/var/www/situs', renamed: false });
    expect(fsn.has('/var/www/situs/lib/x.php')).toBe(true);
    expect(trashDirs()).toHaveLength(0);
    expect(cmds()).toContain(`'mv' '--' '${TRASH_ROOT}/${id}/data' '/var/www/situs'`);
  });

  it('folder asal sudah hilang: dibuat lagi saat memulihkan', async () => {
    addFile('/srv/proyek/a/b.txt', 10);
    const id = await trashed('/srv/proyek/a/b.txt');
    removeTree('/srv/proyek');
    const r = await call(app, owner, 'POST', url('/trash/restore'), { id });
    expect(r.statusCode).toBe(200);
    expect(fsn.has('/srv/proyek/a/b.txt')).toBe(true);
    expect(cmds()).toContain("'mkdir' '-p' '--' '/srv/proyek/a'");
  });

  it('nama sudah dipakai: 409 dulu, lalu "rename" memberi nama baru dan tidak menimpa', async () => {
    const id = await trashed('/var/www/a.txt');
    addFile('/var/www/a.txt', 999); // file baru dengan nama sama
    const clash = await call(app, owner, 'POST', url('/trash/restore'), { id });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error).toBe('exists');
    expect(clash.json().message).toMatch(/nama baru/);
    expect(fsn.get('/var/www/a.txt')!.size).toBe(999);
    expect(trashDirs()).toHaveLength(1);

    addFile('/var/www/a (dipulihkan).txt', 1);
    const ren = await call(app, owner, 'POST', url('/trash/restore'), { id, onConflict: 'rename' });
    expect(ren.statusCode).toBe(200);
    expect(ren.json()).toEqual({ ok: true, path: '/var/www/a (dipulihkan 2).txt', renamed: true });
    expect(fsn.get('/var/www/a.txt')!.size).toBe(999);
    expect(fsn.get('/var/www/a (dipulihkan 2).txt')!.size).toBe(120);
    expect(trashDirs()).toHaveLength(0);
  });

  it('catatan yang diubah dari dalam VM tidak bisa memulihkan ke folder sistem atau ke dalam sampah', async () => {
    for (const [i, originalPath, error] of [
      ['20260101-000000-aaaaaaaa', '/etc', 'protected_path'],
      ['20260101-000000-bbbbbbbb', `${TRASH_ROOT}/lain/data`, 'invalid_trash_item'],
    ] as const) {
      ensureDir(`${TRASH_ROOT}/${i}/data`);
      texts.set(
        `${TRASH_ROOT}/${i}/meta.json`,
        `${JSON.stringify({ v: 1, id: i, originalPath, name: 'x', kind: 'dir', size: 0, deletedAt: 1, by: 'client' })}\n`,
      );
      const r = await call(app, owner, 'POST', url('/trash/restore'), { id: i });
      expect(r.statusCode, originalPath).toBe(400);
      expect(r.json().error, originalPath).toBe(error);
      expect(
        cmds().some((c) => c.startsWith("'mv'") && c.includes(`${TRASH_ROOT}/${i}/data`)),
      ).toBe(false);
    }
  });

  it('id yang bukan id sampah ditolak sebelum menyentuh VM; id tak dikenal 404', async () => {
    for (const id of ['../etc', '..', '20260101-000000-AAAAAAAA', 'a'.repeat(40), '']) {
      for (const p of ['/trash/restore', '/trash/purge']) {
        execLog.length = 0;
        const r = await call(app, owner, 'POST', url(p), { id });
        expect(r.statusCode, `${p} ${id}`).toBe(400);
        expect(execLog, `${p} ${id}`).toHaveLength(0);
      }
    }
    const unknown = '20260101-000000-cccccccc';
    expect(
      (await call(app, owner, 'POST', url('/trash/restore'), { id: unknown })).statusCode,
    ).toBe(404);
    expect((await call(app, owner, 'POST', url('/trash/purge'), { id: unknown })).statusCode).toBe(
      404,
    );
  });

  it('hapus selamanya satu item', async () => {
    const a = await trashed('/var/www/a.txt');
    const b = await trashed('/var/www/situs');
    const r = await call(app, owner, 'POST', url('/trash/purge'), { id: a });
    expect(r.statusCode).toBe(200);
    expect(trashDirs()).toEqual([`${TRASH_ROOT}/${b}`]);
    expect(cmds()).toContain(`'rm' '-rf' '--' '${TRASH_ROOT}/${a}'`);
  });

  it('kosongkan sampah menghapus semuanya dan melaporkan jumlahnya', async () => {
    await trashed('/var/www/a.txt');
    await trashed('/var/www/situs');
    const r = await call(app, owner, 'POST', url('/trash/empty'));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, count: 2 });
    expect(trashDirs()).toHaveLength(0);
    expect(fsn.has(TRASH_ROOT)).toBe(true);
  });

  it('item yang melewati masa simpan dihapus otomatis saat membuka daftar dan saat menghapus', async () => {
    const old = await trashed('/var/www/a.txt');
    mtimes.set(`${TRASH_ROOT}/${old}`, Date.now() - 31 * 86_400_000);
    const fresh = await trashed('/var/www/situs'); // menghapus item lama sekalian
    expect(trashDirs()).toEqual([`${TRASH_ROOT}/${fresh}`]);

    const old2 = '20250101-000000-dddddddd';
    ensureDir(`${TRASH_ROOT}/${old2}`);
    mtimes.set(`${TRASH_ROOT}/${old2}`, Date.now() - 40 * 86_400_000);
    const r = await call(app, owner, 'GET', url('/trash'));
    expect(r.json().items.map((i: { id: string }) => i.id)).toEqual([fresh]);
    expect(fsn.has(`${TRASH_ROOT}/${old2}`)).toBe(false);

    const rows = audit('files.trash-purge');
    expect(rows.map((x) => x.target)).toEqual(['otomatis', 'otomatis']);
    expect(rows.map((x) => JSON.parse(x.meta!).count)).toEqual([1, 1]);
  });
});

describe('otorisasi dan audit', () => {
  it('client lain mendapat 404 dan tidak menyentuh VM; tanpa login 401', async () => {
    const id = await trashed('/var/www/a.txt');
    for (const [m, p, body] of [
      ['POST', '/delete', { path: '/var/www/situs' }],
      ['GET', '/trash', undefined],
      ['POST', '/trash/restore', { id }],
      ['POST', '/trash/purge', { id }],
      ['POST', '/trash/empty', {}],
    ] as const) {
      execLog.length = 0;
      expect((await call(app, null, m, url(p), body)).statusCode, `${m} ${p}`).toBe(401);
      expect((await call(app, other, m, url(p), body)).statusCode, `${m} ${p}`).toBe(404);
      expect(execLog, `${m} ${p}`).toHaveLength(0);
    }
    expect(trashDirs()).toHaveLength(1);
    expect(fsn.has('/var/www/situs')).toBe(true);
  });

  it('audit mencatat aksi sampah tanpa isi file maupun catatan', async () => {
    const id = await trashed('/var/www/a.txt');
    await call(app, owner, 'POST', url('/trash/restore'), { id });
    const id2 = await trashed('/var/www/situs');
    await call(app, owner, 'POST', url('/trash/purge'), { id: id2 });
    await trashed('/var/www/a.txt');
    await call(app, owner, 'POST', url('/trash/empty'));

    const rows = audit('files.trash%');
    expect(rows.map((r) => r.action)).toEqual([
      'files.trash',
      'files.trash-restore',
      'files.trash',
      'files.trash-purge',
      'files.trash',
      'files.trash-empty',
    ]);
    expect(rows[0]).toMatchObject({ target: '/var/www/a.txt' });
    expect(JSON.parse(rows[0]!.meta!)).toMatchObject({ id, kind: 'file', size: 120 });
    expect(rows[3]).toMatchObject({ target: '/var/www/situs' });
    expect(JSON.parse(rows[5]!.meta!)).toEqual({ count: 1 });
    expect(JSON.stringify(rows)).not.toMatch(/deletedAt|"v":1/);
  });

  it('suspend memutus akses ke sampah', async () => {
    const user = ctx.db
      .prepare("SELECT id FROM users WHERE email = 'pemilik@contoh.com'")
      .get() as {
      id: string;
    };
    ctx.db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(user.id);
    execLog.length = 0;
    const r = await call(app, owner, 'GET', url('/trash'));
    expect(r.statusCode).toBe(401); // sesi pemilik ikut diputus saat akun ditangguhkan (dan tak ada akses ke VM)
    expect(execLog).toHaveLength(0);
  });
});
