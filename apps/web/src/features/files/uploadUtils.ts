import { formatBytes } from '../../lib/format';

export type ConflictChoice = 'skip' | 'replace' | 'both';

export interface UploadItem {
  id: number;
  file: File;
  /** Folder tujuan, dikunci saat unggahan dimulai (pengguna boleh pindah folder selama mengunggah). */
  dir: string;
  /** Nama di folder tujuan (bisa berbeda dari nama file bila memilih "simpan keduanya"). */
  name: string;
  overwrite: boolean;
  status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled';
  loaded: number;
  /** Kecepatan terkini dalam byte/detik (0 bila belum diketahui). */
  speed: number;
  error?: string;
  code?: string;
}

/** Nama salinan, sama dengan aturan server: "laporan.txt" -> "laporan (salinan).txt" -> "laporan (salinan 2).txt". */
export function copyName(name: string, n: number, isDir = false): string {
  const dot = isDir ? -1 : name.lastIndexOf('.');
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  return `${stem} (salinan${n > 1 ? ` ${n}` : ''})${ext}`;
}

/** Nama pertama yang belum dipakai di `taken` (nama itu sendiri bila masih bebas). */
export function uniqueName(name: string, taken: ReadonlySet<string>, isDir = false): string {
  if (!taken.has(name)) return name;
  for (let n = 1; n < 1000; n++) {
    const c = copyName(name, n, isDir);
    if (!taken.has(c)) return c;
  }
  return `${name}-${Date.now()}`;
}

/**
 * Pengukur kecepatan: rata-rata bergerak eksponensial atas selisih byte per selisih waktu, supaya angka di layar
 * tidak melompat-lompat. Mengembalikan byte/detik.
 */
export function createSpeedMeter(smoothing = 0.3) {
  let lastLoaded = 0;
  let lastTime = 0;
  let speed = 0;
  return {
    sample(loaded: number, now: number): number {
      if (lastTime === 0) {
        lastLoaded = loaded;
        lastTime = now;
        return 0;
      }
      const dt = (now - lastTime) / 1000;
      if (dt < 0.25) return speed; // terlalu rapat: abaikan agar stabil
      const instant = Math.max(0, (loaded - lastLoaded) / dt);
      speed = speed === 0 ? instant : speed * (1 - smoothing) + instant * smoothing;
      lastLoaded = loaded;
      lastTime = now;
      return speed;
    },
  };
}

export const formatSpeed = (bytesPerSec: number): string =>
  bytesPerSec > 0 ? `${formatBytes(Math.round(bytesPerSec))}/dtk` : '-';

/** Perkiraan sisa waktu, mis. "45 dtk", "3 mnt 10 dtk", "1 jam 5 mnt". Kosong bila belum bisa diperkirakan. */
export function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (bytesPerSec <= 0 || remainingBytes <= 0) return '';
  const s = Math.ceil(remainingBytes / bytesPerSec);
  if (s < 60) return `${s} dtk`;
  if (s < 3600) return `${Math.floor(s / 60)} mnt ${s % 60} dtk`;
  const h = Math.floor(s / 3600);
  return `${h} jam ${Math.floor((s % 3600) / 60)} mnt`;
}

export interface Conflict {
  name: string;
  isDir: boolean;
  /** Info file yang sudah ada di tujuan. */
  existingSize: number;
  existingMtime: number;
  /** Info item baru (hanya untuk unggahan dari komputer). */
  newSize?: number;
  newMtime?: number;
  /** Menimpa folder tidak diizinkan. */
  canReplace: boolean;
}

/** Terapkan pilihan per nama: kembalikan nama-nama yang diproses beserta tindakannya. */
export function resolveChoices(
  names: string[],
  conflicts: ReadonlySet<string>,
  choices: Readonly<Record<string, ConflictChoice>>,
): { name: string; action: 'new' | ConflictChoice }[] {
  const out: { name: string; action: 'new' | ConflictChoice }[] = [];
  for (const name of names) {
    if (!conflicts.has(name)) out.push({ name, action: 'new' });
    else out.push({ name, action: choices[name] ?? 'both' });
  }
  return out;
}
