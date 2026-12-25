import type { Job } from '../../lib/types';

export type Family = 'php' | 'node-server' | 'node-static' | 'python' | 'static' | 'unknown';

/** Hasil analisis source (bentuk yang dikirim server; bagian yang tidak dipakai UI tidak dimodelkan). */
export interface AnalysisView {
  family: Family;
  framework: string;
  label: string;
  hints: string[];
  warnings: string[];
  problems: string[];
  php: {
    siteKind: 'laravel' | 'php';
    db: 'mysql' | 'pgsql' | 'sqlite' | null;
    frontendBuild: boolean;
    redis: boolean;
  } | null;
  node: { hasBuild: boolean; start: string | null; outDir: string | null } | null;
  python: { start: string } | null;
  env: { key: string; value: string }[];
}

export type SessionStatus = 'staging' | 'ready' | 'failed' | 'deploying' | 'done';

export interface SessionView {
  id: string;
  name: string;
  source:
    { kind: 'zip'; filename: string; bytes: number } | { kind: 'git'; url: string; branch: string };
  status: SessionStatus;
  error: string | null;
  jobId: string | null;
  deployJobId: string | null;
  analysis: AnalysisView | null;
  result: {
    kind: 'site' | 'app';
    id: string;
    name: string;
    domain: string | null;
    port: number | null;
    /** Situs ini dijadikan situs utama Nginx (juga terbuka lewat IP VM). */
    main?: boolean;
    /** Port akses tambahan (http://IP-VM:port). */
    accessPort?: number | null;
    /** Deploy berhasil tetapi ada yang perlu ditindaklanjuti. */
    warning?: string;
  } | null;
  created: boolean;
  /** Proyek yang sedang diperbarui (sesi "Perbarui"); null/tidak ada = deploy baru. */
  target?: SessionTarget | null;
}

export interface SessionTarget {
  ref: string;
  kind: 'site' | 'app';
  name: string;
  label: string;
  /** Folder proyek dan berkas .env di VM (untuk tautan File Manager). */
  path: string;
  envPath: string | null;
}

export interface SessionStarted {
  session: SessionView;
  job: Job;
}

export interface SessionListItem {
  id: string;
  name: string;
  status: SessionStatus;
  label: string | null;
  /** Sesi pembaruan proyek yang sudah ada (bukan deploy baru). */
  update?: boolean;
  touched: number;
}

export type ProjectFamily = 'laravel' | 'php' | 'static' | 'node' | 'python';

/** Proyek yang sudah di-deploy (situs atau aplikasi) dan bisa diperbarui. */
export interface ProjectView {
  ref: string;
  kind: 'site' | 'app';
  family: ProjectFamily;
  label: string;
  name: string;
  domain: string | null;
  path: string;
  envPath: string | null;
  phpVersion: string | null;
  git: { url: string; branch: string } | null;
  keep: string[];
  main: boolean;
  accessPort?: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface UpdatePlanData {
  deps: DepView[];
  blockers: string[];
  warnings: string[];
  chosen: {
    phpVersion: string | null;
    migrate: boolean;
    optimize: boolean;
    buildFrontend: boolean;
  };
  steps: string[];
  /** Aplikasi: perintah setup yang akan dijalankan. */
  setup: string[];
}

export interface UpdatePlanResponse {
  plan: UpdatePlanData;
  keep: {
    /** Tersimpan dari pembaruan sebelumnya. */
    saved: string[];
    /** Saran panel: berkas lazim konfigurasi yang ada di VM dan di versi baru. */
    suggested: string[];
    /** Yang dilindungi bila tidak diubah pengguna. */
    chosen: string[];
    /** Selalu dilindungi panel (mis. .env, storage/). */
    protected: string[];
  };
  /** Nama variabel di .env.example baru yang belum ada di .env (hanya nama). */
  envMissing: string[];
  os: string;
}

export interface UpdateChoices {
  migrate?: boolean;
  optimize?: boolean;
  buildFrontend?: boolean;
  keep?: string[];
}

export type DepState = 'ok' | 'install' | 'warn' | 'blocked';
export interface DepView {
  id: string;
  label: string;
  state: DepState;
  detail: string;
}

export interface PlanData {
  deps: DepView[];
  installs: { item: string; version?: string }[];
  blockers: string[];
  warnings: string[];
  chosen: {
    phpVersion: string | null;
    webServer: 'nginx' | 'apache' | null;
    migrate: boolean;
    optimize: boolean;
    createDb: boolean;
    seed?: boolean;
    buildFrontend: boolean;
  };
  phpChoices: { version: string; installed: boolean }[];
  needWebServerChoice: boolean;
  domain: 'required' | 'optional' | 'none';
  steps: string[];
  /** Pilihan "situs utama" Nginx: ditawarkan hanya bila belum ada situs utama lain. */
  defaultSite?: { offered: boolean; chosen: boolean; note: string | null };
  accessPort?: {
    offered: boolean;
    port: number | null;
    suggested: number | null;
    note: string | null;
  };
  seed?: { offered: boolean; note: string | null };
}

export interface PlanResponse {
  plan: PlanData;
  os: string;
  suggestedDomain: string;
}

export interface PlanChoices {
  domain: string | null;
  phpVersion?: string;
  webServer?: 'nginx' | 'apache';
  migrate?: boolean;
  optimize?: boolean;
  createDb?: boolean;
  buildFrontend?: boolean;
  makeDefault?: boolean;
  seed?: boolean;
  port?: 'auto' | 'none' | number;
}

/** Aturan sama dengan server (yang tetap memeriksa ulang). */
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const GIT_URL_RE = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~/-]+$/i;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const nameProblem = (v: string): string | null =>
  NAME_RE.test(v)
    ? null
    : 'Nama 2-31 karakter: huruf kecil di awal, lalu huruf kecil, angka, atau tanda minus.';

export const domainProblem = (v: string): string | null =>
  v === '' || DOMAIN_RE.test(v)
    ? null
    : 'Domain tidak valid. Contoh: blog.contoh.com (huruf kecil, tanpa http://).';

export const gitProblem = (url: string, branch: string): string | null =>
  !GIT_URL_RE.test(url.trim())
    ? 'URL harus https:// tanpa kredensial, contoh https://github.com/user/repo.git'
    : !BRANCH_RE.test(branch.trim())
      ? 'Nama branch tidak valid.'
      : null;

/** Aturan sama dengan server (yang tetap memeriksa ulang): jalur relatif, tanpa spasi/wildcard/"..", maks. 6 tingkat. */
/** Batas jumlah berkas yang dilindungi per proyek (sama dengan server). */
export const KEEP_MAX = 40;
const KEEP_SEGMENT_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/;
export function normalizeKeep(raw: string): string | null {
  const p = raw
    .trim()
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  if (p === '' || p.length > 200) return null;
  const segs = p.split('/');
  if (segs.length > 6) return null;
  if (segs.some((x) => !KEEP_SEGMENT_RE.test(x) || /^\.+$/.test(x))) return null;
  if (segs[0] === '.git') return null;
  return segs.join('/');
}
export const keepProblem = (raw: string): string | null =>
  normalizeKeep(raw) !== null
    ? null
    : 'Jalur tidak valid. Tulis relatif terhadap folder proyek tanpa spasi atau karakter khusus, mis. includes/koneksi.php.';

/** Nilai yang kemungkinan rahasia ditampilkan sebagai titik-titik. */
export const isSecretKey = (k: string): boolean =>
  /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|PRIVATE|API_?KEY|_KEY$|CREDENTIAL|DSN)/i.test(k);

/** Kembalikan pesan masalah pada daftar variabel lingkungan, atau null. Baris kosong diabaikan. */
export function envProblem(rows: { key: string; value: string }[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const key = r.key.trim();
    if (key === '' && r.value === '') continue;
    if (!ENV_KEY_RE.test(key))
      return `Nama variabel "${key.slice(0, 30)}" tidak valid: huruf, angka, dan garis bawah (tidak diawali angka).`;
    if (seen.has(key)) return `Variabel ${key} diisi dua kali.`;
    seen.add(key);
    if (r.value.length > 500 || /[\r\n\0]/.test(r.value))
      return `Nilai ${key} tidak valid: maksimal 500 karakter dan tanpa baris baru.`;
  }
  return null;
}

/** Tab halaman Website tempat proyek yang sudah ada dikelola. */
export const projectTab = (family: ProjectFamily): 'php' | 'node' | 'python' =>
  family === 'node' ? 'node' : family === 'python' ? 'python' : 'php';

/** Tautan File Manager ke folder proyek; dengan `edit` langsung membuka berkas itu di editor. */
export const filesLink = (vmId: string, path: string, edit?: string | null): string =>
  `/vms/${vmId}/files?path=${encodeURIComponent(path)}${edit ? `&edit=${encodeURIComponent(edit)}` : ''}`;

/** Tab halaman Website yang menampilkan hasil deploy. */
export const resultTab = (family: Family): 'php' | 'node' | 'python' =>
  family === 'node-server' ? 'node' : family === 'python' ? 'python' : 'php';

export const depTone = {
  ok: 'success',
  install: 'info',
  warn: 'warning',
  blocked: 'error',
} as const;
export const depLabel = {
  ok: 'Sudah ada',
  install: 'Akan dipasang',
  warn: 'Perhatian',
  blocked: 'Terhalang',
} as const;
