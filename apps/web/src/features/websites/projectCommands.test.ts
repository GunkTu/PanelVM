import { describe, expect, it } from 'vitest';
import {
  checkEnvVars,
  detectNodeFramework,
  detectPyFramework,
  installCommand,
  MODULE_RE,
  nodePlan,
  nodePreset,
  pythonPlan,
  scriptCommand,
  slugFromPath,
} from './projectCommands';

// Aturan yang sama dengan server (apps/server/src/modules/tasks/spec.ts).
const COMMAND_RE = /^[A-Za-z0-9_./:=@+,-]+(?: [A-Za-z0-9_./:=@+,-]+)*$/;
const ok = (c: string) => COMMAND_RE.test(c.replaceAll('{PORT}', '0'));

describe('perintah Node', () => {
  it('install dan script per package manager, semuanya lolos aturan perintah server', () => {
    expect(installCommand('npm', true)).toBe('npm ci');
    expect(installCommand('npm', false)).toBe('npm install');
    expect(installCommand('yarn', true)).toBe('yarn install');
    expect(installCommand('pnpm', false)).toBe('pnpm install');
    expect(scriptCommand('npm', 'start')).toBe('npm start');
    expect(scriptCommand('npm', 'build')).toBe('npm run build');
    expect(scriptCommand('yarn', 'start:prod')).toBe('yarn start:prod');
    expect(scriptCommand('pnpm', 'start')).toBe('pnpm start');
    expect(scriptCommand('pnpm', 'build')).toBe('pnpm run build');
    for (const c of ['npm ci', 'yarn install', 'pnpm install', scriptCommand('npm', 'start:prod')])
      expect(ok(c), c).toBe(true);
  });
});

describe('pythonPlan', () => {
  const base = {
    way: 'gunicorn' as const,
    venv: true,
    requirements: 'requirements.txt',
    module: 'app:app',
    workers: 2,
    customCommand: '',
  };

  it('gunicorn: pip requirements lalu pip gunicorn, perintah memakai {PORT} dan venv', () => {
    const p = pythonPlan(base);
    expect(p.problem).toBeNull();
    expect(p.setup).toEqual([
      './venv/bin/pip install -r requirements.txt',
      './venv/bin/pip install gunicorn',
    ]);
    expect(p.command).toBe('./venv/bin/gunicorn -b 127.0.0.1:{PORT} -w 2 app:app');
    for (const c of [...p.setup, p.command]) expect(ok(c), c).toBe(true);
  });

  it('uvicorn dan perintah sendiri', () => {
    expect(
      pythonPlan({ ...base, way: 'uvicorn', module: 'main:app', requirements: '' }).command,
    ).toBe('./venv/bin/uvicorn main:app --host 127.0.0.1 --port {PORT}');
    const c = pythonPlan({
      ...base,
      way: 'command',
      customCommand: ' ./venv/bin/python app.py ',
      requirements: '',
    });
    expect(c).toMatchObject({ command: './venv/bin/python app.py', setup: [], problem: null });
  });

  it('masalah dijelaskan: tanpa venv, modul salah, path salah, perintah kosong', () => {
    expect(pythonPlan({ ...base, venv: false }).problem).toMatch(/virtualenv/);
    expect(pythonPlan({ ...base, venv: false, requirements: '', way: 'gunicorn' }).problem).toMatch(
      /virtualenv/,
    );
    expect(pythonPlan({ ...base, module: 'app' }).problem).toMatch(/nama:objek/);
    expect(pythonPlan({ ...base, module: 'app:app; id' }).problem).toMatch(/nama:objek/);
    expect(pythonPlan({ ...base, requirements: '../etc/passwd' }).problem).toMatch(/tidak valid/);
    expect(
      pythonPlan({ ...base, way: 'command', customCommand: '  ', requirements: '' }).problem,
    ).toMatch(/perintah/i);
  });

  it('jumlah worker dibatasi 1 sampai 16', () => {
    expect(pythonPlan({ ...base, workers: 0 }).command).toContain('-w 1 ');
    expect(pythonPlan({ ...base, workers: 99 }).command).toContain('-w 16 ');
  });

  it('MODULE_RE', () => {
    for (const m of ['app:app', 'config.wsgi:application', 'main:app'])
      expect(MODULE_RE.test(m), m).toBe(true);
    for (const m of ['app', ':app', 'a:b:c', 'app:app x', '1a:b'])
      expect(MODULE_RE.test(m), m).toBe(false);
  });
});

describe('checkEnvVars', () => {
  it('membuang baris kosong, merapikan nama, dan menolak yang salah', () => {
    expect(
      checkEnvVars([
        { key: ' A ', value: '1' },
        { key: '', value: '' },
      ]),
    ).toEqual({ vars: [{ key: 'A', value: '1' }], problem: null });
    expect(checkEnvVars([{ key: '1A', value: 'x' }]).problem).toMatch(/tidak valid/);
    expect(checkEnvVars([{ key: 'A', value: 'x\ny' }]).problem).toMatch(/baris baru/);
    expect(
      checkEnvVars([
        { key: 'A', value: '1' },
        { key: 'A', value: '2' },
      ]).problem,
    ).toMatch(/dua kali/);
    expect(checkEnvVars([{ key: 'A', value: 'x'.repeat(501) }]).problem).toMatch(/panjang/);
  });
});

describe('slugFromPath', () => {
  it('nama proyek dari nama folder', () => {
    expect(slugFromPath('/var/www/Toko Saya')).toBe('toko-saya');
    expect(slugFromPath('/var/www/api_v2/')).toBe('api-v2');
    expect(slugFromPath('/var/www/123')).toBe('');
    expect(slugFromPath('/')).toBe('');
  });
});

describe('preset framework Node', () => {
  const info = {
    scripts: ['dev', 'build', 'start'],
    frameworks: [] as string[],
    hasNodeModules: false,
  };

  it('React/Vue: install, build, pasang serve, sajikan folder hasil build', () => {
    const s = nodePreset('vue', info);
    expect(s).toMatchObject({ buildScript: 'build', spaDir: 'dist', installDeps: true });
    const p = nodePlan({ pm: 'npm', hasLock: true, s, customCommand: '' });
    expect(p.setup).toEqual(['npm ci', 'npm run build', 'npm install --no-save serve']);
    expect(p.command).toBe('./node_modules/.bin/serve -s dist -l tcp://127.0.0.1:{PORT}');
    for (const c of [...p.setup, p.command]) expect(ok(c), c).toBe(true);
    expect(p.problem).toBeNull();
  });

  it('Create React App memakai folder build; folder tidak valid ditolak', () => {
    const s = nodePreset('react', { ...info, frameworks: ['Create React App'] });
    expect(s.spaDir).toBe('build');
    expect(
      nodePlan({ pm: 'npm', hasLock: false, s: { ...s, spaDir: '../etc' }, customCommand: '' })
        .problem,
    ).toMatch(/tidak valid/);
  });

  it('Express: tanpa build, jalankan script start', () => {
    const s = nodePreset('express', { ...info, hasNodeModules: true });
    expect(s).toMatchObject({
      buildScript: '',
      spaDir: '',
      startScript: 'start',
      installDeps: false,
    });
    const p = nodePlan({ pm: 'pnpm', hasLock: true, s, customCommand: '' });
    expect(p.command).toBe('pnpm start');
    expect(p.setup).toEqual([]);
  });

  it('deteksi dari hasil periksa folder', () => {
    expect(detectNodeFramework(['Express'])).toBe('express');
    expect(detectNodeFramework(['Vite', 'Vue.js'])).toBe('vue');
    expect(detectNodeFramework(['Vite', 'React'])).toBe('react');
    expect(detectNodeFramework(['Next.js', 'React'])).toBe('other');
    expect(detectNodeFramework([])).toBeNull();
    expect(detectPyFramework(['flask', 'gunicorn'])).toBe('flask');
    expect(detectPyFramework(['django'])).toBe('django');
    expect(detectPyFramework(['streamlit'])).toBeNull();
  });
});

describe('Django', () => {
  it('migrasi dan collectstatic ikut setup, setelah pip install', () => {
    const p = pythonPlan({
      way: 'gunicorn',
      venv: true,
      requirements: 'requirements.txt',
      module: 'config.wsgi:application',
      workers: 2,
      customCommand: '',
      django: { migrate: true, collectstatic: true },
    });
    expect(p.problem).toBeNull();
    expect(p.setup).toEqual([
      './venv/bin/pip install -r requirements.txt',
      './venv/bin/pip install gunicorn',
      './venv/bin/python manage.py migrate --noinput',
      './venv/bin/python manage.py collectstatic --noinput',
    ]);
    for (const c of [...p.setup, p.command]) expect(ok(c), c).toBe(true);
  });
});
