import type { ExitVerdict, Step } from './install.js';

/** Tanpa locale UTF-8, unzip menulis nama berkas non-ASCII sebagai "#U00e9" sehingga tautan di web rusak. */
export const UNZIP_ENV = { LC_ALL: 'C.UTF-8' };

/**
 * Arti kode keluar `unzip` selain 0 (lihat `man unzip`). 1 = selesai dengan peringatan, mis. nama berkas
 * unicode di dua header zip tidak sama; berkasnya tetap terekstrak. Tanpa TTY (SSH exec), zip berpassword
 * keluar dengan 5 dan metode kompresi asing dengan 81, jadi keduanya tetap gagal.
 */
export function unzipVerdict(code: number, output: string): ExitVerdict | null {
  const skipped = /^\s*skipping:/m.test(output);
  if (code === 1 && !skipped)
    return {
      warn: 'unzip memberi peringatan (lihat di atas), tetapi berkas tetap terekstrak. Proses dilanjutkan.',
    };
  if (code === 82 || /unable to get password|incorrect password/i.test(output))
    return {
      fail: 'Zip ini berpassword sehingga tidak bisa diekstrak. Buat ulang zip tanpa password, lalu coba lagi.',
    };
  if (code === 81 || skipped)
    return {
      fail: 'Sebagian isi zip tidak bisa diekstrak karena format kompresinya tidak didukung VM. Buat ulang zip dengan kompresi biasa (Deflate), lalu coba lagi.',
    };
  return null;
}

export const unzipStep = (archive: string, dest: string): Step => ({
  title: 'Ekstrak arsip zip',
  argv: ['unzip', '-q', '-o', archive, '-d', dest],
  env: UNZIP_ENV,
  timeoutMs: 10 * 60_000,
  judge: unzipVerdict,
});
