/**
 * Penyusun perintah untuk form "Tambah proyek" Node/Python. Hanya merangkai string yang kemudian divalidasi ketat
 * lagi di server (tanpa kutip, $, ;, |, &, dst.), jadi semua nilai yang masuk di sini harus lolos aturan yang sama.
 */
export type PackageManager = 'npm' | 'yarn' | 'pnpm';
export type PythonWay = 'command' | 'gunicorn' | 'uvicorn';

export const installCommand = (pm: PackageManager, hasLock: boolean): string =>
  pm === 'npm' ? (hasLock ? 'npm ci' : 'npm install') : `${pm} install`;

export const scriptCommand = (pm: PackageManager, script: string): string => {
  if (pm === 'yarn') return `yarn ${script}`;
  if (script === 'start') return `${pm} start`;
  return `${pm} run ${script}`;
};

/** Nama script package.json yang aman dipakai di perintah. */
export const SCRIPT_RE = /^[A-Za-z0-9:_.-]{1,40}$/;
/** modul:objek untuk gunicorn/uvicorn, mis. app:app, config.wsgi:application, main:app. */
export const MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_]*$/;
export const REQ_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,98}$/;

export interface PythonPlan {
  command: string;
  setup: string[];
  problem: string | null;
}

/**
 * Rencana Python. Dengan virtualenv semua perintah memakai ./venv/bin/...; tanpa venv, pip sistem tidak bisa dipakai
 * sebagai www-data, jadi pemasangan dependensi hanya ditawarkan bersama venv.
 */
export function pythonPlan(o: {
  way: PythonWay;
  venv: boolean;
  requirements: string;
  module: string;
  workers: number;
  customCommand: string;
}): PythonPlan {
  const setup: string[] = [];
  const bin = (name: string) => (o.venv ? `./venv/bin/${name}` : name);
  if (o.requirements.trim()) {
    if (!o.venv)
      return {
        command: '',
        setup,
        problem: 'Pasang dependensi butuh virtualenv. Centang "Buat virtualenv".',
      };
    if (!REQ_PATH_RE.test(o.requirements.trim()) || o.requirements.includes('..'))
      return {
        command: '',
        setup,
        problem: 'Path file dependensi tidak valid (mis. requirements.txt).',
      };
    setup.push(`./venv/bin/pip install -r ${o.requirements.trim()}`);
  }
  if (o.way === 'command') {
    return {
      command: o.customCommand.trim(),
      setup,
      problem: o.customCommand.trim() ? null : 'Isi perintah menjalankan.',
    };
  }
  if (!o.venv)
    return {
      command: '',
      setup,
      problem: `${o.way === 'gunicorn' ? 'Gunicorn' : 'Uvicorn'} dipasang di virtualenv. Centang "Buat virtualenv".`,
    };
  if (!MODULE_RE.test(o.module.trim()))
    return {
      command: '',
      setup,
      problem: 'Isi modul dengan bentuk nama:objek, mis. app:app atau config.wsgi:application.',
    };
  const workers = Math.min(16, Math.max(1, Math.floor(o.workers) || 1));
  setup.push(`./venv/bin/pip install ${o.way}`);
  return {
    command:
      o.way === 'gunicorn'
        ? `${bin('gunicorn')} -b 127.0.0.1:{PORT} -w ${workers} ${o.module.trim()}`
        : `${bin('uvicorn')} ${o.module.trim()} --host 127.0.0.1 --port {PORT}`,
    setup,
    problem: null,
  };
}

export interface EnvVar {
  key: string;
  value: string;
}
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Variabel yang diisi (baris kosong dibuang) beserta pesan masalah pertama bila ada. */
export function checkEnvVars(vars: EnvVar[]): { vars: EnvVar[]; problem: string | null } {
  const filled = vars.filter((v) => v.key.trim() !== '' || v.value !== '');
  const seen = new Set<string>();
  for (const v of filled) {
    if (!ENV_KEY_RE.test(v.key.trim()))
      return {
        vars: filled,
        problem: `Nama variabel "${v.key.trim().slice(0, 30)}" tidak valid (huruf, angka, garis bawah; tidak diawali angka).`,
      };
    if (v.value.length > 500 || /[\r\n]/.test(v.value))
      return {
        vars: filled,
        problem: `Nilai ${v.key.trim()} terlalu panjang atau berisi baris baru.`,
      };
    if (seen.has(v.key.trim()))
      return { vars: filled, problem: `Variabel ${v.key.trim()} diisi dua kali.` };
    seen.add(v.key.trim());
  }
  return { vars: filled.map((v) => ({ key: v.key.trim(), value: v.value })), problem: null };
}

export const slugFromPath = (path: string): string => {
  const last = path.split('/').filter(Boolean).pop() ?? '';
  const s = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z]/.test(s) ? s.slice(0, 31) : '';
};
