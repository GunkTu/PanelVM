import type { CopyKind } from './awsCopyApi';

/** Pratinjau "Tarik dari AWS" (bentuknya sama dengan PullPlan di server). */
export interface PullPlan {
  source: {
    kind: CopyKind;
    id: string;
    title: string;
    domain: string;
    type: 'laravel' | 'php' | 'node' | 'static';
    rootPath: string;
  };
  awsName: string;
  aws: {
    configured: boolean;
    approved: boolean;
    reachable: boolean;
    siteExists: boolean;
    /** Situs sedang melayani pengunjung di AWS: hanya dalam keadaan ini data boleh ditarik. */
    siteActive: boolean;
    frozen: boolean;
    error: string | null;
  };
  awsDb: { name: string; engine: string; version: string; bytes: number } | null;
  awsPaths: {
    path: string;
    exists: boolean;
    files: number;
    bytes: number;
    newestMs: number | null;
  }[];
  home: {
    engine: { flavor: string; version: string; managed: boolean; problem?: string } | null;
    databases: string[];
    database: string | null;
    tables: { name: string; rows: number; rowsExact: boolean; bytes: number }[];
    /** Keadaan folder/berkas yang sama di CT, untuk dibandingkan dengan awsPaths. */
    paths: {
      path: string;
      exists: boolean;
      files: number;
      bytes: number;
      newestMs: number | null;
    }[];
  };
  compare: {
    table: string;
    aws: number | null;
    home: number | null;
    awsExact: boolean;
    homeExact: boolean;
  }[];
  suggestion: {
    paths: string[];
    sinceMs: number | null;
    sinceAt: number | null;
    database: string | null;
  };
  applied: { paths: string[]; sinceMs: number | null };
  warnings: string[];
}

const PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,4}$/;
const FORBIDDEN_SEGMENTS = new Set(['.', '..', '.git', 'node_modules', 'vendor']);
const FORBIDDEN_PREFIXES = ['bootstrap/cache', 'storage/framework', 'storage/logs'];

/** Alasan folder ditolak, atau null. Aturan sama dengan server (yang tetap memeriksa ulang). */
export function pullPathProblem(p: string): string | null {
  if (!PATH_RE.test(p)) return 'hanya huruf, angka, titik, garis bawah, minus, dan garis miring';
  const segs = p.split('/');
  if (segs.some((s) => FORBIDDEN_SEGMENTS.has(s)))
    return 'tidak boleh memuat . .. .git node_modules vendor';
  if (segs[0]!.startsWith('.env')) return 'berkas .env tidak ikut ditarik';
  if (FORBIDDEN_PREFIXES.some((f) => p === f || p.startsWith(`${f}/`)))
    return 'folder cache, sesi, dan log tidak ikut ditarik';
  return null;
}

/** Pisahkan isian folder (koma atau baris baru), buang yang kosong dan duplikat. */
export function parsePullPaths(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,]+/)
        .map((p) => p.trim().replace(/\/+$/, ''))
        .filter(Boolean),
    ),
  ];
}
