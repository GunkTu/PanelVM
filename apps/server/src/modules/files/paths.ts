import { posix } from 'node:path';
import { z } from 'zod';
import { AppError } from '../../errors.js';

/** Path absolut POSIX yang dinormalisasi di server. Menolak NUL, path relatif, dan terlalu panjang. */
export const remotePath = z
  .string()
  .min(1, 'Path tidak boleh kosong.')
  .max(4096, 'Path terlalu panjang.')
  .refine((p) => !p.includes('\0'), 'Path memuat karakter tidak valid.')
  .refine((p) => p.startsWith('/'), 'Path harus absolut (diawali /).')
  .transform((p) => {
    const n = posix.normalize(p);
    return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
  });

/**
 * Direktori sistem tingkat atas. Client memang root di VM-nya, tapi menghapus/memindah/chmod rekursif
 * direktori ini hampir pasti salah klik, jadi diblokir untuk mencegah kebingungan.
 */
/** Tempat sampah panel di tiap VM (lihat trash.ts). Tidak boleh dihapus/dipindah dari file manager; kosongkan lewat menu Sampah. */
export const TRASH_ROOT = '/var/lib/panelvm-trash';

const PROTECTED = new Set([
  TRASH_ROOT,
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/lib/x86_64-linux-gnu',
  '/media',
  '/mnt',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
  '/var/lib', // memuat Tempat Sampah panel
]);

export const isProtectedPath = (p: string): boolean => PROTECTED.has(p);

export function assertNotProtected(p: string): void {
  if (isProtectedPath(p)) {
    throw new AppError(
      400,
      'protected_path',
      `Folder sistem "${p}" dilindungi dan tidak bisa dihapus, dipindah, atau diubah rekursif dari panel. Pilih folder di dalamnya.`,
    );
  }
}

export const baseName = (p: string): string => posix.basename(p);
export const dirName = (p: string): string => posix.dirname(p);

/** Nama file/folder tunggal (tanpa slash). */
export const entryName = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (n) => !n.includes('/') && !n.includes('\0') && n !== '.' && n !== '..',
    'Nama tidak valid (tanpa "/" dan bukan "." atau "..").',
  );

/** Gabungkan folder dan nama menjadi path absolut. */
export const joinRemote = (dir: string, name: string): string =>
  dir === '/' ? `/${name}` : `${dir}/${name}`;

/** Folder `child` berada di dalam (atau sama dengan) `parent`. Dipakai mencegah menyalin folder ke dirinya sendiri. */
export const isInside = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);

/**
 * Nama untuk salinan yang bentrok: "laporan.txt" -> "laporan (salinan).txt" -> "laporan (salinan 2).txt".
 * Folder tidak punya ekstensi. File tersembunyi (".env") dianggap tanpa ekstensi.
 */
export function copyName(name: string, n: number, isDir: boolean): string {
  return suffixName(name, 'salinan', n, isDir);
}

/** Nama untuk item yang dipulihkan dari sampah saat nama aslinya sudah dipakai: "laporan (dipulihkan).txt". */
export function restoredName(name: string, n: number, isDir: boolean): string {
  return suffixName(name, 'dipulihkan', n, isDir);
}

function suffixName(name: string, label: string, n: number, isDir: boolean): string {
  const dot = isDir ? -1 : name.lastIndexOf('.');
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  return `${stem} (${label}${n > 1 ? ` ${n}` : ''})${ext}`;
}

const TAR_RE = /\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar)$/i;
export const archiveKind = (name: string): 'zip' | 'tar' | null =>
  /\.zip$/i.test(name) ? 'zip' : TAR_RE.test(name) ? 'tar' : null;
/** Nama folder tujuan ekstrak dari nama arsip: "situs.tar.gz" -> "situs". */
export const archiveStem = (name: string): string =>
  name.replace(TAR_RE, '').replace(/\.zip$/i, '') || 'hasil-ekstrak';

/** Gambar yang boleh ditampilkan langsung (inline); selain ini selalu diunduh. SVG/HTML sengaja tidak ada. */
export const INLINE_IMAGE: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};
export const inlineImageType = (name: string): string | null => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (INLINE_IMAGE[name.slice(dot + 1).toLowerCase()] ?? null) : null;
};
