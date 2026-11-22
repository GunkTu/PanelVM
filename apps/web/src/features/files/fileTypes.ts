import type { FileEntry } from '../../lib/types';

export type EntryKind = 'dir' | 'image' | 'archive' | 'binary' | 'text';

/** Batas ukuran file yang dibuka di editor (sama dengan batas server: 1 MB). */
export const EDIT_LIMIT_BYTES = 1024 * 1024;

// SVG sengaja dianggap teks (bisa diedit), bukan gambar: server tidak menampilkannya inline.
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;
const ARCHIVE = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;
const BINARY =
  /\.(exe|dll|so|bin|iso|img|jar|class|o|a|woff2?|ttf|otf|eot|sqlite3?|db|gz|bz2|xz|7z|rar|deb|rpm|apk|psd|pdf|docx?|xlsx?|pptx?|odt|mp[34]|mkv|avi|mov|webm|wav|flac|ogg)$/i;

export const isArchiveName = (name: string): boolean => ARCHIVE.test(name);

/**
 * Perilaku klik pada sebuah entri: folder dibuka, gambar dipratinjau, arsip ditawari ekstrak, file biner atau
 * terlalu besar ditawari unduh, selain itu langsung dibuka di editor teks.
 */
export function kindOf(e: Pick<FileEntry, 'name' | 'type' | 'size'>): EntryKind {
  if (e.type === 'dir') return 'dir';
  if (IMAGE.test(e.name)) return 'image';
  if (ARCHIVE.test(e.name)) return 'archive';
  if (BINARY.test(e.name) || e.size > EDIT_LIMIT_BYTES) return 'binary';
  return 'text';
}

/** Tebakan nama file dari URL unduhan (segmen terakhir path), atau string kosong. */
export function filenameFromUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    if (u.hostname.endsWith('google.com')) return ''; // Drive: nama tidak ada di URL
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '');
    return /^[^/\\]{1,255}$/.test(last) && last !== '.' && last !== '..' ? last : '';
  } catch {
    return '';
  }
}

export const ACTION_LABEL: Record<string, string> = {
  upload: 'Unggah',
  upload_url: 'Unduh dari URL',
  download: 'Unduh',
  edit: 'Edit',
  mkdir: 'Buat folder',
  rename: 'Ganti nama',
  delete: 'Hapus',
  chmod: 'Ubah izin',
  chown: 'Ubah pemilik',
  archive: 'Arsipkan',
  extract: 'Ekstrak',
  copy: 'Salin',
  move: 'Pindah',
};
