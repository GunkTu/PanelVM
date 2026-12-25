import { describe, expect, it } from 'vitest';
import {
  analyzeSnapshot,
  MARKERS,
  parseEnvExample,
  parseSnapshot,
  procfileWeb,
  READ_FILES,
  requirementNames,
  SNAPSHOT_SCRIPT,
  type Snapshot,
} from '../src/modules/autodeploy/detect.js';
import { pickVersion, satisfies } from '../src/modules/autodeploy/version.js';

const snap = (o: {
  files?: Record<string, string>;
  markers?: string[];
  entries?: string[];
  wsgi?: string[];
}): Snapshot => ({
  entries: o.entries ?? ['x'],
  files: new Map(Object.entries(o.files ?? {})),
  markers: new Set(o.markers ?? []),
  wsgi: o.wsgi ?? [],
});
const json = (v: unknown) => JSON.stringify(v);

describe('versi', () => {
  it.each([
    ['8.2', '^8.1', true],
    ['8.0', '^8.1', false],
    ['9.0', '^8.1', false],
    ['8.3', '>=8.1', true],
    ['8.3', '>=8.1 <8.3', false],
    ['8.2', '>=8.1,<8.3', true],
    ['8.2', '8.1.*', false],
    ['8.1', '8.1.*', true],
    ['8.1', '^7.4|^8.0', true],
    ['7.3', '^7.4||^8.0', false],
    ['8.3', '~8.1.0', false],
    ['8.1', '~8.1.0', true],
    ['8.3', '~8.1', true],
    ['7.4', '>=7.2.5', true],
    ['8.4', '<=8.3', false],
    ['8.3', '<=8.3', true],
    ['8.0', '>7.4', true],
    ['8.1', '8.0 - 8.2', true],
    ['8.3', '8.0 - 8.2', false],
    ['8.3', '*', true],
    ['8.3', '', true],
    ['8.3', 'dev-master', true], // tidak dikenali tidak membatasi
    ['8.3', '^8.2@dev', true],
    // Node
    ['20.11.1', '>=18', true],
    ['16.20.0', '>=18.0.0', false],
    ['18.19.0', '^18.18.0 || >=20', true],
    ['20.0.0', '20', true],
    ['18.0.0', '20', false],
    // Python
    ['3.11', '>=3.9,<4', true],
    ['3.8', '>=3.9,<4', false],
    ['3.11', '~=3.9', true],
    ['3.11', '==3.11.*', true],
    ['3.10', '==3.11.*', false],
    ['3.12', '!=3.12.*', false],
  ] as const)('%s memenuhi "%s" = %s', (v, c, want) => {
    expect(satisfies(v, c)).toBe(want);
  });

  it('pickVersion mengikuti urutan preferensi dan batas', () => {
    const all = ['7.4', '8.0', '8.1', '8.2', '8.3', '8.4'];
    const pref = ['8.3', '8.2', '8.4', '8.1', '8.0', '7.4'];
    expect(pickVersion(all, '^8.1', pref)).toBe('8.3');
    expect(pickVersion(all, '>=7.2 <8.2', pref)).toBe('8.1');
    expect(pickVersion(all, '^9.0', pref)).toBeNull();
    expect(pickVersion(['8.0', '8.4'], '*', ['8.3'])).toBe('8.4');
  });
});

describe('pembaca snapshot', () => {
  it('skrip statis dan terbatas pada daftar tetap', () => {
    expect(SNAPSHOT_SCRIPT).toContain('cd "$1"');
    for (const f of READ_FILES) expect(SNAPSHOT_SCRIPT).toContain(`'${f}'`);
    for (const f of MARKERS) expect(SNAPSHOT_SCRIPT).toContain(`'${f}'`);
    // tidak ada interpolasi `${...}` JavaScript yang tersisa di skrip akhir
    expect(SNAPSHOT_SCRIPT).not.toMatch(/\$\{/);
  });

  it('memecah keluaran dan menolak batas palsu dari isi berkas', () => {
    const t = 'TOKEN123';
    const out = [
      `${t}:LS`,
      'artisan',
      'composer.json',
      `${t}:FILE:composer.json`,
      '{"require":{"php":"^8.2"}}',
      // isi berkas mencoba memalsukan bagian lain tanpa tahu token
      'TOKEN999:FILE:package.json',
      '{"name":"palsu"}',
      `${t}:FILE:../../etc/passwd`,
      'rahasia',
      `${t}:MARK`,
      'artisan',
      'bukan-penanda',
      `${t}:WSGI`,
      './proj/wsgi.py',
      './proj/../../../etc/x',
      `${t}:END`,
      'sampah setelah akhir',
    ].join('\n');
    const s = parseSnapshot(out, t);
    expect(s.entries).toEqual(['artisan', 'composer.json']);
    expect([...s.files.keys()]).toEqual(['composer.json']);
    expect(s.files.get('composer.json')).toContain('TOKEN999:FILE:package.json');
    expect([...s.markers]).toEqual(['artisan']);
    expect(s.wsgi).toEqual(['./proj/wsgi.py']);
  });
});

describe('Laravel dan PHP', () => {
  const laravel = (over: Record<string, unknown> = {}, extra: Parameters<typeof snap>[0] = {}) =>
    snap({
      entries: ['artisan', 'composer.json', 'app', 'public'],
      markers: ['artisan', 'public/index.php', ...(extra.markers ?? [])],
      files: {
        'composer.json': json({
          require: { php: '^8.2', 'laravel/framework': '^11.0', 'ext-redis': '*', ...over },
        }),
        ...(extra.files ?? {}),
      },
    });

  it('menilai DatabaseSeeder: bawaan Laravel, buatan sendiri, atau kosong; dan kebutuhan paket dev', () => {
    const run = (body: string) =>
      `<?php\nclass DatabaseSeeder extends Seeder\n{\n    public function run(): void\n    {\n${body}\n    }\n}\n`;
    const seederOf = (text?: string, composer: Record<string, unknown> = {}) =>
      analyzeSnapshot(
        snap({
          files: {
            'composer.json': json({ require: { 'laravel/framework': '^11.0' }, ...composer }),
            ...(text ? { 'database/seeders/DatabaseSeeder.php': text } : {}),
          },
          markers: ['artisan'],
        }),
      ).php!;
    expect(seederOf().seeder).toBe('none');
    expect(seederOf(run('')).seeder).toBe('none');
    // Laravel 10: seluruh isi dikomentari
    expect(
      seederOf(run("        // User::factory()->create(['email' => 'test@example.com']);")).seeder,
    ).toBe('none');
    expect(
      seederOf(run("        User::factory()->create(['email' => 'test@example.com']);")).seeder,
    ).toBe('default');
    expect(seederOf(run('        $this->call(RoleSeeder::class);')).seeder).toBe('custom');
    expect(seederOf().seedNeedsDev).toBe(false);
    expect(seederOf(run(''), { 'require-dev': { 'fakerphp/faker': '^1.23' } }).seedNeedsDev).toBe(
      true,
    );
  });

  it('mengenali Laravel, versi PHP yang cocok, dan ekstensi dari composer.json', () => {
    const a = analyzeSnapshot(laravel());
    expect(a).toMatchObject({ family: 'php', framework: 'laravel', label: 'Laravel 11' });
    expect(a.php!.siteKind).toBe('laravel');
    expect(a.php!.compatible).toEqual(['8.2', '8.3', '8.4']);
    expect(a.php!.extensions).toEqual(['redis']);
    expect(a.php!.redis).toBe(true);
    expect(a.problems).toEqual([]);
  });

  it('minimum PHP mengikuti versi Laravel walau composer.json tidak menulis php', () => {
    const a = analyzeSnapshot(
      snap({
        markers: ['artisan'],
        files: { 'composer.json': json({ require: { 'laravel/framework': '^10.0' } }) },
      }),
    );
    expect(a.php!.compatible).toEqual(['8.1', '8.2', '8.3', '8.4']);
  });

  it('syarat PHP yang mustahil menjadi masalah yang jelas', () => {
    const a = analyzeSnapshot(laravel({ php: '^9.5' }));
    expect(a.php!.compatible).toEqual([]);
    expect(a.problems[0]).toMatch(/Tidak ada versi PHP/);
  });

  it('database dari .env.example: sqlite, mysql, pgsql; bawaan Laravel = mysql', () => {
    const env = (v: string) => ({ files: { '.env.example': v } });
    expect(analyzeSnapshot(laravel({}, env('DB_CONNECTION=sqlite\n'))).php!.db).toBe('sqlite');
    expect(analyzeSnapshot(laravel({}, env('DB_CONNECTION=mariadb\n'))).php!.db).toBe('mysql');
    expect(analyzeSnapshot(laravel({}, env('DB_CONNECTION=pgsql\n'))).php!.db).toBe('pgsql');
    expect(analyzeSnapshot(laravel({}, env('# DB_CONNECTION=sqlite\nAPP_NAME=x\n'))).php!.db).toBe(
      'mysql',
    );
  });

  it('butuh build frontend hanya bila ada builder, script build, dan hasil build belum ada', () => {
    const pkg = {
      files: {
        'package.json': json({ scripts: { build: 'vite build' }, devDependencies: { vite: '^5' } }),
      },
    };
    expect(analyzeSnapshot(laravel({}, pkg)).php!.frontendBuild).toBe(true);
    expect(
      analyzeSnapshot(laravel({}, { ...pkg, markers: ['public/build/manifest.json'] })).php!
        .frontendBuild,
    ).toBe(false);
    expect(analyzeSnapshot(laravel()).php!.frontendBuild).toBe(false);
  });

  it('Redis dari .env.example dikenali; ekstensi yang tidak bisa dipasang diberi peringatan', () => {
    const a = analyzeSnapshot(
      laravel({ 'ext-swoole': '*' }, { files: { '.env.example': 'CACHE_STORE=redis\n' } }),
    );
    expect(a.php!.redis).toBe(true);
    expect(a.warnings.join(' ')).toMatch(/swoole/);
  });

  it('PHP biasa, Symfony, CodeIgniter, WordPress, dan folder public', () => {
    const symfony = analyzeSnapshot(
      snap({ files: { 'composer.json': json({ require: { 'symfony/framework-bundle': '^7' } }) } }),
    );
    expect(symfony).toMatchObject({ framework: 'symfony', label: 'Symfony' });
    expect(symfony.php).toMatchObject({ siteKind: 'php', docRoot: 'public' });

    const ci = analyzeSnapshot(
      snap({ files: { 'composer.json': json({ require: { 'codeigniter4/framework': '^4' } }) } }),
    );
    expect(ci.label).toBe('CodeIgniter 4');

    const wp = analyzeSnapshot(
      snap({ markers: ['index.php', 'wp-config-sample.php', 'wp-content'] }),
    );
    expect(wp).toMatchObject({ framework: 'wordpress', label: 'WordPress' });
    expect(wp.php!.db).toBe('mysql');

    const plain = analyzeSnapshot(snap({ markers: ['index.php'] }));
    expect(plain).toMatchObject({ family: 'php', framework: 'php' });
    expect(plain.php!.docRoot).toBeNull();

    const pub = analyzeSnapshot(snap({ markers: ['public/index.php'] }));
    expect(pub.php!.docRoot).toBe('public');
  });
});

describe('Node.js', () => {
  const node = (pkg: Record<string, unknown>, extra: Parameters<typeof snap>[0] = {}) =>
    analyzeSnapshot(
      snap({
        markers: ['package-lock.json', ...(extra.markers ?? [])],
        files: { 'package.json': json(pkg), ...(extra.files ?? {}) },
      }),
    );

  it('Next.js server memakai script start dan butuh build', () => {
    const a = node({
      dependencies: { next: '14.1.0', react: '18' },
      scripts: { build: 'next build', start: 'next start' },
    });
    expect(a).toMatchObject({ family: 'node-server', framework: 'nextjs', label: 'Next.js 14' });
    expect(a.node).toMatchObject({ start: 'npm run start', install: 'ci', hasBuild: true });
  });

  it('Next.js dengan output export menjadi situs statis', () => {
    const a = node(
      { dependencies: { next: '14' }, scripts: { build: 'next build' } },
      { files: { 'next.config.mjs': "export default { output: 'export' }" } },
    );
    expect(a).toMatchObject({ family: 'node-static', framework: 'nextjs-export' });
    expect(a.staticDocRoot).toBe('out');
  });

  it('Nuxt 3, NestJS, Express', () => {
    expect(
      node({ dependencies: { nuxt: '^3.9.0' }, scripts: { build: 'nuxt build' } }).node!.start,
    ).toBe('node .output/server/index.mjs');
    const nest = node({
      dependencies: { '@nestjs/core': '^10' },
      scripts: { build: 'nest build', 'start:prod': 'node dist/main' },
    });
    expect(nest).toMatchObject({ framework: 'nestjs' });
    expect(nest.node!.start).toBe('npm run start:prod');
    const ex = node({ dependencies: { express: '^4' }, main: 'server.js' });
    expect(ex).toMatchObject({ family: 'node-server', framework: 'express' });
    expect(ex.node!.start).toBe('node server.js');
    expect(
      node({ dependencies: { express: '^4' }, scripts: { start: 'node app.js' } }).node!.start,
    ).toBe('npm run start');
  });

  it('Vite, CRA, Vue CLI, Angular, Astro, SvelteKit adalah situs statis hasil build', () => {
    const vite = node(
      { devDependencies: { vite: '^5', react: '^18' }, scripts: { build: 'vite build' } },
      { files: { 'vite.config.ts': "export default { build: { outDir: 'public_html' } }" } },
    );
    expect(vite).toMatchObject({ family: 'node-static', framework: 'vite', label: 'Vite + React' });
    expect(vite.staticDocRoot).toBe('public_html');
    expect(
      node({ dependencies: { 'react-scripts': '5' }, scripts: { build: 'x' } }).staticDocRoot,
    ).toBe('build');
    expect(
      node({ devDependencies: { '@vue/cli-service': '5' }, scripts: { build: 'x' } }).staticDocRoot,
    ).toBe('dist');
    expect(node({ dependencies: { astro: '4' }, scripts: { build: 'x' } }).staticDocRoot).toBe(
      'dist',
    );
    expect(
      node({
        devDependencies: { '@sveltejs/kit': '2', '@sveltejs/adapter-static': '3' },
        scripts: { build: 'x' },
      }).staticDocRoot,
    ).toBe('build');
    const svNode = node({
      devDependencies: { '@sveltejs/kit': '2', '@sveltejs/adapter-node': '5' },
      scripts: { build: 'x' },
    });
    expect(svNode.node!.start).toBe('node build');
    expect(
      node({ devDependencies: { '@sveltejs/kit': '2', '@sveltejs/adapter-auto': '3' } })
        .problems[0],
    ).toMatch(/adapter-auto/);

    const ng = node(
      {
        dependencies: { '@angular/core': '^17' },
        devDependencies: { '@angular/cli': '^17' },
        scripts: { build: 'ng build' },
      },
      {
        files: {
          'angular.json': json({
            projects: {
              app: {
                architect: {
                  build: {
                    builder: '@angular-devkit/build-angular:application',
                    options: { outputPath: 'dist/app' },
                  },
                },
              },
            },
          }),
        },
      },
    );
    expect(ng.framework).toBe('angular');
    expect(ng.staticDocRoot).toBe('dist/app/browser');
  });

  it('Vite + Express dianggap server (bukan statis)', () => {
    const a = node({
      dependencies: { express: '4' },
      devDependencies: { vite: '5' },
      scripts: { start: 'node s.js' },
    });
    expect(a.family).toBe('node-server');
  });

  it('batas Node dari engines atau .nvmrc, pnpm/yarn diberi peringatan, dependensi native dicatat', () => {
    const a = node(
      {
        dependencies: { express: '4', bcrypt: '5' },
        engines: { node: '>=20' },
        scripts: { start: 'node i.js' },
      },
      { markers: ['pnpm-lock.yaml'] },
    );
    expect(a.node).toMatchObject({ constraint: '>=20', pm: 'pnpm', native: ['bcrypt'] });
    expect(a.warnings.join(' ')).toMatch(/pnpm/);
    const nvm = node(
      { dependencies: { express: '4' }, scripts: { start: 'x' } },
      { files: { '.nvmrc': 'v18.19.0\n' } },
    );
    expect(nvm.node!.constraint).toBe('18.19.0');
  });

  it('tanpa package-lock memakai npm install; package.json rusak menjadi masalah; tak dikenali', () => {
    const a = analyzeSnapshot(
      snap({
        files: {
          'package.json': json({ dependencies: { express: '4' }, scripts: { start: 'x' } }),
        },
      }),
    );
    expect(a.node!.install).toBe('install');
    const bad = analyzeSnapshot(snap({ files: { 'package.json': '{ rusak' } }));
    expect(bad.problems[0]).toMatch(/bukan JSON/);
    const lib = node({ dependencies: { lodash: '4' } });
    expect(lib.family).toBe('unknown');
    expect(lib.problems[0]).toMatch(/script "start"/);
  });

  it('Procfile dipakai bila aman; perintah berbahaya ditolak', () => {
    expect(procfileWeb('web: node server.js\nworker: node w.js', 'node')).toBe('node server.js');
    expect(procfileWeb('web: node server.js --port $PORT', 'node')).toBe(
      'node server.js --port {PORT}',
    );
    expect(procfileWeb('web: node a.js; rm -rf /', 'node')).toBeNull();
    expect(procfileWeb('web: gunicorn app:app -b 0.0.0.0:$PORT', 'python')).toBe(
      'venv/bin/gunicorn app:app -b 127.0.0.1:{PORT}',
    );
    expect(procfileWeb('web: $(curl x)', 'node')).toBeNull();
    expect(procfileWeb(undefined, 'node')).toBeNull();
  });

  it('contoh .env: rahasia dikosongkan, PORT dan NODE_ENV dilewati, komentar diabaikan', () => {
    const env = parseEnvExample(
      [
        '# komentar',
        'PORT=3000',
        'NODE_ENV=development',
        'API_URL="https://x.test" # ket',
        'JWT_SECRET=ganti',
        'DB_PASSWORD=abc',
        'export LOG_LEVEL=info',
        'API_URL=dobel',
        'ADMIN_API_KEY=k',
      ].join('\n'),
    );
    expect(env).toEqual([
      { key: 'API_URL', value: 'https://x.test' },
      { key: 'JWT_SECRET', value: '' },
      { key: 'DB_PASSWORD', value: '' },
      { key: 'LOG_LEVEL', value: 'info' },
      { key: 'ADMIN_API_KEY', value: '' },
    ]);
  });
});

describe('Python', () => {
  const py = (files: Record<string, string>, extra: Parameters<typeof snap>[0] = {}) =>
    analyzeSnapshot(snap({ files, markers: extra.markers, wsgi: extra.wsgi }));

  it('nama paket dari requirements.txt', () => {
    expect(
      [
        ...requirementNames(
          'Flask==2.3\n# c\n-r base.txt\ngunicorn>=21 ; python_version>"3"\nPillow[x]\ngit+https://x/y.git\nmy_pkg.sub\n',
        ),
      ].sort(),
    ).toEqual(['flask', 'gunicorn', 'my-pkg-sub', 'pillow']);
  });

  it('Flask dengan objek app, gunicorn ditambahkan bila belum ada', () => {
    const a = py({
      'requirements.txt': 'flask\n',
      'app.py': 'from flask import Flask\napp = Flask(__name__)\n',
    });
    expect(a).toMatchObject({ family: 'python', framework: 'flask', label: 'Flask' });
    expect(a.python).toMatchObject({
      start: 'venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 app:app',
      extraPackages: ['gunicorn'],
    });
    const b = py({
      'requirements.txt': 'flask\ngunicorn\n',
      'app.py': 'application = Flask(__name__)\n',
    });
    expect(b.python!.extraPackages).toEqual([]);
  });

  it('Flask dengan create_app memakai berkas pembungkus yang dibuat panel', () => {
    const a = py({
      'requirements.txt': 'flask\n',
      'app/__init__.py': 'def create_app():\n    pass\n',
    });
    expect(a.python!.shim).toEqual({
      file: 'panelvm_wsgi.py',
      content: expect.stringContaining('from app import create_app'),
    });
    expect(a.python!.start).toContain('panelvm_wsgi:application');
  });

  it('FastAPI memakai uvicorn', () => {
    const a = py({ 'requirements.txt': 'fastapi\nuvicorn\n', 'main.py': 'app = FastAPI()\n' });
    expect(a.framework).toBe('fastapi');
    expect(a.python!.start).toBe('venv/bin/uvicorn main:app --host 127.0.0.1 --port {PORT}');
    expect(a.python!.extraPackages).toEqual([]);
  });

  it('Django: modul wsgi dari manage.py, migrasi tidak otomatis', () => {
    const a = py(
      {
        'requirements.txt': 'Django>=4\npsycopg2\n',
        'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'toko.settings')\n",
      },
      { wsgi: ['./toko/wsgi.py'] },
    );
    expect(a).toMatchObject({ framework: 'django', label: 'Django' });
    expect(a.python).toMatchObject({
      django: true,
      start: 'venv/bin/gunicorn --bind 127.0.0.1:{PORT} --workers 2 toko.wsgi:application',
      extraPackages: ['gunicorn'],
      systemPackages: ['libpq-dev', 'build-essential'],
    });
  });

  it('batas Python dari runtime.txt dan pyproject; Pipfile tanpa requirements ditolak', () => {
    expect(
      py({
        'requirements.txt': 'flask',
        'app.py': 'app = Flask(x)',
        'runtime.txt': 'python-3.11.4',
      }).python!.constraint,
    ).toBe('==3.11');
    expect(
      py({
        'pyproject.toml': 'requires-python = ">=3.9"\ndependencies = ["flask"]',
        'app.py': 'app = Flask(x)',
      }).python!.constraint,
    ).toBe('>=3.9');
    const pipenv = py({ Pipfile: '[packages]\nflask = "*"' });
    expect(pipenv.problems.join(' ')).toMatch(/Pipfile/);
  });

  it('modul dengan karakter berbahaya tidak pernah masuk ke perintah', () => {
    const a = py({
      'requirements.txt': 'flask\n',
      'app.py': 'app = Flask(__name__)\n',
      Procfile: 'web: gunicorn app:app && curl evil',
    });
    expect(a.python!.start).not.toContain('evil');
  });

  it('tanpa framework dikenali tetapi ada main.py: dijalankan sebagai skrip dengan peringatan', () => {
    const a = py({ 'requirements.txt': 'requests\n', 'main.py': 'print(1)\n' });
    expect(a.python!.start).toBe('venv/bin/python main.py');
    expect(a.warnings.join(' ')).toMatch(/Framework web tidak dikenali/);
  });
});

describe('statis dan tidak dikenali', () => {
  it('index.html di folder utama atau public', () => {
    const a = analyzeSnapshot(snap({ markers: ['index.html'] }));
    expect(a).toMatchObject({ family: 'static', staticDocRoot: '.' });
    expect(analyzeSnapshot(snap({ markers: ['public/index.html'] })).staticDocRoot).toBe('public');
  });

  it('kosong atau tidak dikenali memberi masalah yang menyebut isi folder', () => {
    expect(analyzeSnapshot(snap({ entries: [] })).problems[0]).toMatch(/kosong/);
    const a = analyzeSnapshot(snap({ entries: ['foo.bin', 'bar'] }));
    expect(a.family).toBe('unknown');
    expect(a.problems[0]).toMatch(/foo\.bin, bar/);
  });

  it('proyek Python dengan package.json untuk aset tetap dikenali sebagai Python', () => {
    const a = analyzeSnapshot(
      snap({
        files: {
          'package.json': json({ dependencies: { vite: '5' } }),
          'requirements.txt': 'django\n',
          'manage.py': "'DJANGO_SETTINGS_MODULE', 'p.settings'",
        },
        wsgi: ['./p/wsgi.py'],
      }),
    );
    expect(a.framework).toBe('django');
    expect(a.warnings.join(' ')).toMatch(/package\.json/);
  });
});
