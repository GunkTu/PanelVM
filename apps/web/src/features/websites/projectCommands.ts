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
  /** Django: perintah manage.py yang dijalankan saat setup (butuh virtualenv). */
  django?: { migrate: boolean; collectstatic: boolean };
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
  if (o.django?.migrate) setup.push('./venv/bin/python manage.py migrate --noinput');
  if (o.django?.collectstatic) setup.push('./venv/bin/python manage.py collectstatic --noinput');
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

// --- Preset framework ---

export type NodeFramework = 'express' | 'react' | 'vue' | 'other';
export type PyFramework = 'django' | 'flask' | 'fastapi' | 'other';

export interface Preset<Id extends string> {
  id: Id;
  label: string;
  hint: string;
}

export const NODE_PRESETS: Preset<NodeFramework>[] = [
  {
    id: 'express',
    label: 'Express.js',
    hint: 'Server Node biasa. Dijalankan dengan script start, aplikasi harus membaca process.env.PORT.',
  },
  {
    id: 'react',
    label: 'React',
    hint: 'Di-build (npm run build) lalu hasilnya disajikan sebagai situs statis.',
  },
  {
    id: 'vue',
    label: 'Vue.js',
    hint: 'Di-build (npm run build) lalu hasilnya disajikan sebagai situs statis.',
  },
  {
    id: 'other',
    label: 'Lainnya',
    hint: 'Next.js, NestJS, atau script sendiri. Atur manual di bawah.',
  },
];

export const PY_PRESETS: Preset<PyFramework>[] = [
  {
    id: 'django',
    label: 'Django',
    hint: 'Gunicorn + migrasi database. Isi ALLOWED_HOSTS di settings dengan domain Anda.',
  },
  {
    id: 'flask',
    label: 'Flask',
    hint: 'Gunicorn. Modul biasanya app:app (file app.py, objek app).',
  },
  { id: 'fastapi', label: 'FastAPI', hint: 'Uvicorn. Modul biasanya main:app.' },
  { id: 'other', label: 'Lainnya', hint: 'Streamlit atau perintah sendiri. Atur manual di bawah.' },
];

export interface NodeSettings {
  installDeps: boolean;
  buildScript: string;
  startMode: 'script' | 'custom';
  startScript: string;
  /** Folder hasil build yang disajikan statis (React/Vue), atau '' bila bukan situs statis. */
  spaDir: string;
}

/**
 * Isian bawaan untuk framework Node. `frameworks` dan `scripts` berasal dari "Periksa folder" (boleh kosong).
 * React/Vue: build lalu sajikan folder hasil build; ini tidak bergantung pada preview server Vite (yang menolak
 * Host selain localhost).
 */
export function nodePreset(
  id: NodeFramework,
  o: { scripts: string[]; frameworks: string[]; hasNodeModules: boolean },
): NodeSettings {
  const has = (s: string) => o.scripts.includes(s);
  if (id === 'react' || id === 'vue') {
    return {
      installDeps: !o.hasNodeModules,
      buildScript: has('build') || o.scripts.length === 0 ? 'build' : '',
      startMode: 'script',
      startScript: 'start',
      spaDir: id === 'react' && o.frameworks.includes('Create React App') ? 'build' : 'dist',
    };
  }
  if (id === 'express') {
    const start = ['start', 'serve', 'prod'].find(has);
    return {
      installDeps: !o.hasNodeModules,
      buildScript: '',
      startMode: 'script',
      startScript: start ?? 'start',
      spaDir: '',
    };
  }
  return {
    installDeps: !o.hasNodeModules,
    buildScript: '',
    startMode: 'script',
    startScript:
      o.scripts.find((s) => ['start', 'serve', 'prod', 'preview'].includes(s)) ?? 'start',
    spaDir: '',
  };
}

export const SPA_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;

/** Framework yang paling cocok dari hasil "Periksa folder" (label dari server). */
export function detectNodeFramework(frameworks: string[]): NodeFramework | null {
  const f = new Set(frameworks);
  if (['Next.js', 'Nuxt', 'NestJS', 'Remix', 'Astro'].some((x) => f.has(x))) return 'other';
  if (f.has('Express')) return 'express';
  if (f.has('Vue.js')) return 'vue';
  if (f.has('React') || f.has('Create React App')) return 'react';
  return null;
}

export function detectPyFramework(frameworks: string[]): PyFramework | null {
  if (frameworks.includes('django')) return 'django';
  if (frameworks.includes('fastapi')) return 'fastapi';
  if (frameworks.includes('flask')) return 'flask';
  return null;
}

export interface NodePlan {
  command: string;
  setup: string[];
  problem: string | null;
}

/** Rencana Node: situs statis (React/Vue) disajikan dengan "serve" yang dipasang lokal di proyek. */
export function nodePlan(o: {
  pm: PackageManager;
  hasLock: boolean;
  s: NodeSettings;
  customCommand: string;
}): NodePlan {
  const setup: string[] = [];
  if (o.s.installDeps) setup.push(installCommand(o.pm, o.hasLock));
  if (o.s.buildScript) setup.push(scriptCommand(o.pm, o.s.buildScript));
  if (o.s.spaDir) {
    if (!SPA_DIR_RE.test(o.s.spaDir) || o.s.spaDir.includes('..'))
      return {
        command: '',
        setup,
        problem: 'Folder hasil build tidak valid (mis. dist atau build).',
      };
    setup.push('npm install --no-save serve');
    return {
      command: `./node_modules/.bin/serve -s ${o.s.spaDir} -l tcp://127.0.0.1:{PORT}`,
      setup,
      problem: null,
    };
  }
  const command =
    o.s.startMode === 'script'
      ? scriptCommand(o.pm, o.s.startScript || 'start')
      : o.customCommand.trim();
  return { command, setup, problem: command ? null : 'Isi perintah menjalankan aplikasi.' };
}
