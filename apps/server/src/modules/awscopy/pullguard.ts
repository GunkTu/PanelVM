import { Writable } from 'node:stream';
import { AppError } from '../../errors.js';

/** Path yang boleh ditarik dari AWS: relatif ke folder situs, maksimal 5 tingkat, tanpa karakter khusus. */
export const PULL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,4}$/;
export const MAX_PULL_PATHS = 10;
const FORBIDDEN_SEGMENTS = new Set(['.', '..', '.git', 'node_modules', 'vendor']);
const FORBIDDEN_PREFIXES = ['bootstrap/cache', 'storage/framework', 'storage/logs'];

/** Alasan sebuah path ditolak, atau null bila boleh. Aturan sama dengan yang diminta dari penerima di AWS. */
export function pullPathProblem(p: string): string | null {
  if (!PULL_PATH_RE.test(p))
    return 'Path hanya boleh huruf, angka, titik, garis bawah, minus, dan garis miring (maksimal 5 tingkat), relatif ke folder situs.';
  const segs = p.split('/');
  if (segs.some((x) => FORBIDDEN_SEGMENTS.has(x)))
    return 'Path tidak boleh memuat ".", "..", ".git", "node_modules", atau "vendor".';
  if (segs[0]!.startsWith('.env')) return 'Berkas .env tidak ikut ditarik.';
  if (FORBIDDEN_PREFIXES.some((f) => p === f || p.startsWith(`${f}/`)))
    return 'Folder cache, sesi, dan log tidak ikut ditarik (tidak berisi data client).';
  return null;
}

/** Validasi daftar path dari permintaan; menghapus duplikat. */
export function validatePullPaths(paths: string[]): string[] {
  const uniq = [...new Set(paths.map((p) => p.trim().replace(/\/+$/, '')).filter(Boolean))];
  if (uniq.length > MAX_PULL_PATHS)
    throw new AppError(
      400,
      'pull_path',
      `Terlalu banyak folder (maksimal ${MAX_PULL_PATHS}). Kurangi daftarnya, lalu coba lagi.`,
    );
  for (const p of uniq) {
    const why = pullPathProblem(p);
    if (why) throw new AppError(400, 'pull_path', `Folder "${p.slice(0, 80)}" ditolak. ${why}`);
  }
  return uniq;
}

/** Baris data (INSERT/REPLACE) dilewati sepenuhnya: mysqldump meng-escape newline di dalam nilai, jadi satu baris = satu pernyataan. */
const DATA_LINE = /^\s*(?:\/\*M?!\d*\s*)?(?:INSERT|REPLACE)\s+(?:IGNORE\s+)?INTO\b/i;
/** Awalan komentar versi bersyarat MySQL/MariaDB, mis. "/*!40101 " atau "/*M!100100 ". */
const VERSION_COMMENT = /^\s*\/\*M?!\d*\s*/;
const HEAD_MAX = 4096;

const DENY: [label: string, re: RegExp][] = [
  ['USE (berpindah database)', /^\s*USE\s/i],
  ['CREATE/DROP DATABASE', /^\s*(?:CREATE|DROP|ALTER)\s+(?:DATABASE|SCHEMA)\b/i],
  ['pengelolaan user', /^\s*(?:CREATE|ALTER|DROP|RENAME)\s+USER\b/i],
  ['GRANT/REVOKE', /^\s*(?:GRANT|REVOKE)\b/i],
  ['SET PASSWORD', /^\s*SET\s+PASSWORD\b/i],
  ['plugin/pustaka', /^\s*(?:INSTALL|UNINSTALL)\s+(?:PLUGIN|SONAME)\b|\bSONAME\b/i],
  ['LOAD DATA', /^\s*LOAD\s+(?:DATA|XML)\b/i],
  [
    'pengaturan global server',
    /^\s*(?:SET\s+(?:@@)?(?:GLOBAL|PERSIST)\b|FLUSH\b|RESET\b|SHUTDOWN\b|KILL\b|CHANGE\s+MASTER\b|START\s+SLAVE\b|STOP\s+SLAVE\b)/i,
  ],
  ['akses berkas server', /\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bLOAD_FILE\s*\(/i],
  ['database sistem', /`(?:mysql|information_schema|performance_schema|sys)`\s*\./i],
];

/**
 * Pemeriksa kewajaran dump SQL dari AWS (menerima teks SQL tidak terkompresi). BUKAN batas keamanan mutlak: ia
 * menolak dump yang bukan dump satu-database biasa (mis. "USE", "GRANT", "CREATE DATABASE", akses database sistem,
 * "INTO OUTFILE") sebelum menyentuh database di CT. Baris data (INSERT) tidak diperiksa sehingga isi data client
 * tidak bisa memicu penolakan palsu. Batas sebenarnya adalah bahwa AWS adalah server milik sendiri, kunci SSH-nya
 * dibatasi, dan database di CT dicadangkan sebelum ditimpa.
 */
export class DumpGuard extends Writable {
  /** Label pelanggaran pertama, atau null bila bersih. */
  violation: string | null = null;
  private head = '';
  private lineLen = 0;
  private data = false;

  private endLine(): void {
    if (this.violation === null && this.lineLen > 0 && !this.data) this.check(this.head);
    this.head = '';
    this.lineLen = 0;
    this.data = false;
  }

  private check(line: string): void {
    if (/^\s*(?:--(?:\s|$)|#)/.test(line)) return; // komentar murni
    const l = line.replace(VERSION_COMMENT, '');
    for (const [label, re] of DENY) {
      if (re.test(l)) {
        this.violation = label;
        return;
      }
    }
  }

  private feed(part: string): void {
    if (part.length === 0) return;
    this.lineLen += part.length;
    if (this.head.length < HEAD_MAX) this.head += part.slice(0, HEAD_MAX - this.head.length);
    if (!this.data && this.head.length >= 48 && DATA_LINE.test(this.head)) this.data = true;
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    // latin1: satu byte satu karakter, jadi batas potongan tidak memotong karakter multibyte (kata kunci SQL hanya ASCII).
    const text = chunk.toString('latin1');
    let pos = 0;
    while (pos < text.length && this.violation === null) {
      const nl = text.indexOf('\n', pos);
      const end = nl === -1 ? text.length : nl;
      this.feed(text.slice(pos, end));
      if (nl === -1) break;
      if (!this.data && this.head.length < 48 && DATA_LINE.test(this.head)) this.data = true;
      this.endLine();
      pos = nl + 1;
    }
    cb(this.violation === null ? null : unsafeDump(this.violation));
  }

  override _final(cb: (e?: Error | null) => void): void {
    if (!this.data && this.head.length < 48 && DATA_LINE.test(this.head)) this.data = true;
    this.endLine();
    cb(this.violation === null ? null : unsafeDump(this.violation));
  }
}

export const unsafeDump = (label: string): AppError =>
  new AppError(
    422,
    'aws_pull_dump_unsafe',
    `Dump dari AWS memuat pernyataan yang bukan bagian dump database biasa (${label}), jadi tidak diimpor dan database di CT tidak disentuh. Periksa dump di server AWS (harus dump satu database tanpa USE/GRANT/CREATE DATABASE), lalu coba lagi.`,
  );
