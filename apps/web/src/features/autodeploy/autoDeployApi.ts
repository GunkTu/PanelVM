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
  } | null;
  created: boolean;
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
  touched: number;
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
    buildFrontend: boolean;
  };
  phpChoices: { version: string; installed: boolean }[];
  needWebServerChoice: boolean;
  domain: 'required' | 'optional' | 'none';
  steps: string[];
  /** Pilihan "situs utama" Nginx: ditawarkan hanya bila belum ada situs utama lain. */
  defaultSite?: { offered: boolean; chosen: boolean; note: string | null };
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
