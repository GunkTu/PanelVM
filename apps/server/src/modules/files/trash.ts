/**
 * Tempat Sampah file manager. Berada di tiap VM (bukan di server panel), di `TRASH_ROOT`:
 *
 *   /var/lib/panelvm-trash/<id>/data       berkas/folder asli yang dipindah (mv, bukan salin)
 *   /var/lib/panelvm-trash/<id>/meta.json  satu baris JSON: asal, nama, jenis, ukuran, waktu
 *
 * Semua operasi lewat SSH exec dengan argv tetap (tanpa SFTP, tanpa interpolasi shell). Data dinamis yang
 * dipakai di perintah hanya path dari `remotePath` (sudah dinormalisasi) dan `id` yang divalidasi regex ketat.
 * Isi `meta.json` dikirim lewat stdin. Fungsi di sini tidak tahu soal koneksi: pemanggil memberi `Run`.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import {
  TRASH_ROOT,
  assertNotProtected,
  baseName,
  dirName,
  isInside,
  joinRemote,
  remotePath,
  restoredName,
} from './paths.js';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Menjalankan satu perintah (argv) di VM. Tidak melempar saat kode keluar bukan 0. */
export type Run = (
  argv: string[],
  opts?: { stdin?: string; timeoutMs?: number },
) => Promise<RunResult>;

const MB = 1024 * 1024;
/** Sisakan ruang segini di disk sampah saat memindah lintas disk, supaya VM tidak kehabisan ruang. */
const FREE_MARGIN_BYTES = 512 * MB;
const MOVE_TIMEOUT_MS = 10 * 60_000;
const MAX_LIST = 2000;
const PURGE_BATCH = 100;

const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{8}$/;
export const trashId = z.string().regex(ID_RE, 'ID item sampah tidak valid.');

const metaSchema = z.object({
  v: z.literal(1),
  id: trashId,
  originalPath: remotePath,
  name: z.string().min(1).max(255),
  kind: z.enum(['file', 'dir', 'link', 'other']),
  size: z.number().int().nonnegative().nullable(),
  deletedAt: z.number().int().nonnegative(),
  by: z.enum(['admin', 'client']),
});
type Meta = z.infer<typeof metaSchema>;

/** Bentuk yang dikirim ke browser (tanpa versi skema). */
export interface TrashItem {
  id: string;
  name: string;
  originalPath: string;
  kind: Meta['kind'];
  size: number | null;
  deletedAt: number;
  by: Meta['by'];
}

const itemDir = (id: string): string => `${TRASH_ROOT}/${id}`;
const toItem = (m: Meta): TrashItem => ({
  id: m.id,
  name: m.name,
  originalPath: m.originalPath,
  kind: m.kind,
  size: m.size,
  deletedAt: m.deletedAt,
  by: m.by,
});

/** Pesan galat untuk pengguna; detail dari stderr dipangkas dan hanya baris terakhir. */
function failure(what: string, r: RunResult): AppError {
  const detail = r.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 240);
  return new AppError(
    422,
    'command_failed',
    `Panel gagal ${what} di VM${detail ? ` (${detail})` : ''}. Coba lagi; bila terus gagal, pakai Hapus permanen atau kerjakan lewat terminal.`,
  );
}

async function must(
  run: Run,
  argv: string[],
  what: string,
  timeoutMs?: number,
): Promise<RunResult> {
  const r = await run(argv, { timeoutMs });
  if (r.code !== 0) throw failure(what, r);
  return r;
}

/** Folder sampah dibuat saat dibutuhkan, hanya terbaca oleh root. */
async function ensureRoot(run: Run): Promise<void> {
  await must(run, ['mkdir', '-p', '-m', '700', '--', TRASH_ROOT], 'menyiapkan Tempat Sampah');
}

async function exists(run: Run, path: string): Promise<boolean> {
  // stat tanpa -L: symlink putus tetap dianggap ada.
  return (await run(['stat', '-c', '%F', '--', path])).code === 0;
}

function kindOf(type: string): Meta['kind'] {
  if (type === 'directory') return 'dir';
  if (type === 'symbolic link') return 'link';
  if (type.startsWith('regular')) return 'file';
  return 'other';
}

/** `YYYYMMDD-HHMMSS-<8 hex>` dalam UTC: terurut menurut waktu dan sulit ditebak. */
export function newTrashId(now: number): string {
  const d = new Date(now).toISOString(); // 2026-12-24T10:20:30.123Z
  const stamp = `${d.slice(0, 10).replaceAll('-', '')}-${d.slice(11, 19).replaceAll(':', '')}`;
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

export interface MoveResult {
  id: string;
  kind: Meta['kind'];
  size: number | null;
}

/** Pindahkan `path` ke sampah. Dipanggil hanya untuk path yang bukan folder terlindungi dan bukan di dalam sampah. */
export async function moveToTrash(
  run: Run,
  opts: { path: string; by: Meta['by']; now: number; maxCrossDeviceBytes: number },
): Promise<MoveResult> {
  const { path, by, now, maxCrossDeviceBytes } = opts;

  const st = await run(['stat', '-c', '%F|%s|%d', '--', path]);
  if (st.code !== 0) {
    throw new AppError(
      404,
      'not_found',
      `"${path}" tidak ditemukan di VM. Muat ulang daftar file lalu coba lagi.`,
    );
  }
  const [type = '', rawSize = '', dev = ''] = st.stdout.trim().split('|');
  const kind = kindOf(type);

  await ensureRoot(run);
  const rootDev = (
    await must(run, ['stat', '-c', '%d', '--', TRASH_ROOT], 'memeriksa Tempat Sampah')
  ).stdout.trim();
  const crossDevice = dev !== rootDev;

  let size: number | null = null;
  if (kind === 'file' || kind === 'link') {
    const n = Number(rawSize);
    size = Number.isSafeInteger(n) && n >= 0 ? n : null;
  } else if (kind === 'dir') {
    try {
      const du = await run(['du', '-sb', '--', path], { timeoutMs: 10_000 });
      const n = Number(du.stdout.split('\t')[0]);
      if (du.code === 0 && Number.isSafeInteger(n) && n >= 0) size = n;
    } catch {
      size = null; // folder sangat besar: ukuran dilewati
    }
  }

  if (crossDevice) {
    const tooBig = (why: string) =>
      new AppError(
        422,
        'trash_too_big',
        `${why} Item ini ada di disk lain daripada Tempat Sampah, jadi memindahkannya berarti menyalin. Pilih Hapus permanen bila memang tidak diperlukan lagi.`,
      );
    if (size === null) throw tooBig('Ukuran item tidak bisa dipastikan.');
    if (size > maxCrossDeviceBytes)
      throw tooBig(
        `Item berukuran ${Math.ceil(size / MB)} MB melebihi batas ${Math.floor(maxCrossDeviceBytes / MB)} MB.`,
      );
    const df = await run(['df', '-B1', '--output=avail', '--', TRASH_ROOT]);
    const avail = Number(df.stdout.trim().split('\n').pop());
    if (df.code === 0 && Number.isFinite(avail) && size > avail - FREE_MARGIN_BYTES)
      throw tooBig('Ruang disk Tempat Sampah tidak cukup.');
  }

  const id = newTrashId(now);
  const dir = itemDir(id);
  const meta: Meta = {
    v: 1,
    id,
    originalPath: path,
    name: baseName(path),
    kind,
    size,
    deletedAt: now,
    by,
  };
  await must(run, ['mkdir', '-m', '700', '--', dir], 'menyiapkan Tempat Sampah');
  try {
    const w = await run(['tee', '--', `${dir}/meta.json`], { stdin: `${JSON.stringify(meta)}\n` });
    if (w.code !== 0) throw failure('menulis catatan Tempat Sampah', w);
    const mv = await run(['mv', '--', path, `${dir}/data`], { timeoutMs: MOVE_TIMEOUT_MS });
    if (mv.code !== 0) throw failure('memindahkan item ke Tempat Sampah', mv);
  } catch (e) {
    await run(['rm', '-rf', '--', dir]).catch(() => undefined); // jangan tinggalkan item setengah jadi
    throw e;
  }
  return { id, kind, size };
}

/** Hapus item yang lebih lama dari `retentionDays`. Mengembalikan id yang dihapus. Gagal tidak melempar. */
export async function purgeExpired(run: Run, retentionDays: number): Promise<string[]> {
  try {
    const found = await run([
      'find',
      TRASH_ROOT,
      '-mindepth',
      '1',
      '-maxdepth',
      '1',
      '-mmin',
      `+${retentionDays * 24 * 60}`,
      '-print',
    ]);
    if (found.code !== 0) return [];
    const prefix = `${TRASH_ROOT}/`;
    const ids = found.stdout
      .split('\n')
      .filter((l) => l.startsWith(prefix) && ID_RE.test(l.slice(prefix.length)))
      .map((l) => l.slice(prefix.length));
    for (let i = 0; i < ids.length; i += PURGE_BATCH) {
      await run(['rm', '-rf', '--', ...ids.slice(i, i + PURGE_BATCH).map(itemDir)], {
        timeoutMs: MOVE_TIMEOUT_MS,
      });
    }
    return ids;
  } catch {
    return [];
  }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LINE_RE = new RegExp(
  `^${escapeRe(TRASH_ROOT)}/(\\d{8}-\\d{6}-[0-9a-f]{8})/meta\\.json:(.*)$`,
);

/** Daftar isi sampah, terbaru dulu. Id diambil dari nama folder, bukan dari isi meta. */
export async function listTrash(run: Run): Promise<TrashItem[]> {
  await ensureRoot(run);
  const r = await run([
    'find',
    TRASH_ROOT,
    '-mindepth',
    '2',
    '-maxdepth',
    '2',
    '-name',
    'meta.json',
    '-exec',
    'grep',
    '-H',
    '-e',
    '',
    '--',
    '{}',
    '+',
  ]);
  // grep keluar 1 untuk meta.json kosong, find lalu ikut 1; selain itu berarti benar-benar gagal.
  if (r.code !== 0 && r.code !== 1) throw failure('membaca Tempat Sampah', r);
  const seen = new Set<string>();
  const items: TrashItem[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = LINE_RE.exec(line);
    if (!m || seen.has(m[1]!)) continue;
    try {
      const parsed = metaSchema.safeParse({ ...(JSON.parse(m[2]!) as object), id: m[1] });
      if (parsed.success) {
        seen.add(m[1]!);
        items.push(toItem(parsed.data));
      }
    } catch {
      // meta rusak: dilewati; "Kosongkan sampah" tetap membersihkannya
    }
  }
  return items.sort((a, b) => b.deletedAt - a.deletedAt).slice(0, MAX_LIST);
}

async function readMeta(run: Run, id: string): Promise<Meta | null> {
  const r = await run(['cat', '--', `${itemDir(id)}/meta.json`]);
  if (r.code !== 0) return null;
  try {
    const parsed = metaSchema.safeParse({ ...(JSON.parse(r.stdout) as object), id });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const notInTrash = () =>
  new AppError(
    404,
    'not_found',
    'Item itu sudah tidak ada di Tempat Sampah (mungkin sudah dipulihkan atau dihapus). Muat ulang daftar sampah.',
  );

export type ConflictMode = 'fail' | 'rename';

export interface RestoreResult {
  path: string;
  renamed: boolean;
  kind: Meta['kind'];
}

/** Kembalikan item ke folder asalnya. Bila namanya sudah dipakai: 409, atau beri nama baru bila `rename`. */
export async function restoreItem(
  run: Run,
  id: string,
  onConflict: ConflictMode,
): Promise<RestoreResult> {
  const meta = await readMeta(run, id);
  if (!meta) throw notInTrash();
  let dest = meta.originalPath;
  // meta.json bisa diubah dari dalam VM; jangan pulihkan ke folder sistem atau ke dalam sampah sendiri.
  assertNotProtected(dest);
  if (isInside(TRASH_ROOT, dest))
    throw new AppError(
      400,
      'invalid_trash_item',
      'Catatan item ini tidak valid sehingga tidak bisa dipulihkan otomatis. Ambil dari folder Tempat Sampah lewat terminal atau hapus permanen.',
    );

  let renamed = false;
  if (await exists(run, dest)) {
    if (onConflict === 'fail')
      throw new AppError(
        409,
        'exists',
        `Sudah ada "${baseName(dest)}" di ${dirName(dest)}. Pilih pulihkan dengan nama baru, atau ubah nama/pindahkan yang lama dulu.`,
      );
    const parent = dirName(dest);
    let found = '';
    for (let n = 1; n <= 50 && !found; n++) {
      const candidate = joinRemote(parent, restoredName(meta.name, n, meta.kind === 'dir'));
      if (!(await exists(run, candidate))) found = candidate;
    }
    if (!found)
      throw new AppError(
        409,
        'exists',
        'Terlalu banyak item bernama sama di folder asal. Pindahkan sebagian dulu, lalu coba lagi.',
      );
    dest = found;
    renamed = true;
  }

  await must(run, ['mkdir', '-p', '--', dirName(dest)], 'menyiapkan folder tujuan');
  await must(run, ['mv', '--', `${itemDir(id)}/data`, dest], 'memulihkan item', MOVE_TIMEOUT_MS);
  await run(['rm', '-rf', '--', itemDir(id)]).catch(() => undefined);
  return { path: dest, renamed, kind: meta.kind };
}

/** Hapus satu item dari sampah selamanya. Mengembalikan catatannya (bila terbaca) untuk audit. */
export async function purgeItem(run: Run, id: string): Promise<Meta | null> {
  if (!(await exists(run, itemDir(id)))) throw notInTrash();
  const meta = await readMeta(run, id);
  await must(
    run,
    ['rm', '-rf', '--', itemDir(id)],
    'menghapus item dari Tempat Sampah',
    MOVE_TIMEOUT_MS,
  );
  return meta;
}

/** Kosongkan seluruh sampah (termasuk sisa yang catatannya rusak). */
export async function emptyTrash(run: Run): Promise<void> {
  await ensureRoot(run);
  await must(
    run,
    ['find', TRASH_ROOT, '-mindepth', '1', '-maxdepth', '1', '-exec', 'rm', '-rf', '--', '{}', '+'],
    'mengosongkan Tempat Sampah',
    MOVE_TIMEOUT_MS,
  );
}
