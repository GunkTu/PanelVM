import { describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import {
  buildPlan,
  COMPOSER_SCRIPT,
  PHP_REPO_SCRIPT,
  REMOVE_OLD_PHP_SOURCES,
} from '../src/modules/software/install.js';
import { parseDpkg, parseOsRelease, parsePolicy } from '../src/modules/software/status.js';

const ubuntu = parseOsRelease(
  'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nPRETTY_NAME="Ubuntu 24.04.5 LTS"',
);
const debian = parseOsRelease(
  'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm',
);
const ctx = { phpVersions: ['8.3', '8.2'], pgVersions: ['16'] };

describe('parser', () => {
  it('os-release', () => {
    expect(ubuntu).toMatchObject({ id: 'ubuntu', codename: 'noble', supported: true });
    expect(debian).toMatchObject({ id: 'debian', versionId: '12', supported: true });
    expect(parseOsRelease('ID=alpine').supported).toBe(false);
  });
  it('dpkg hanya menghitung status ii', () => {
    const m = parseDpkg('nginx\tii \t1.24\nzip\trc \t3.0\nphp8.3-fpm\tii \t8.3.6\n');
    expect([...m.keys()]).toEqual(['nginx', 'php8.3-fpm']);
  });
  it('apt-cache policy', () => {
    const m = parsePolicy(
      'nginx:\n  Installed: (none)\n  Candidate: 1.24.0-2\nmysql-server:\n  Installed: (none)\n  Candidate: (none)\n',
    );
    expect(m.get('nginx')).toBe('1.24.0-2');
    expect(m.get('mysql-server')).toBeNull();
  });
});

describe('buildPlan', () => {
  it('menolak OS yang tidak didukung', () => {
    expect(() => buildPlan({ item: 'nginx' }, parseOsRelease('ID=alpine'), ctx)).toThrow(AppError);
  });

  it('apt update menerima perubahan metadata repositori pihak ketiga (tidak gagal karena label berubah)', () => {
    const update = buildPlan({ item: 'nginx' }, ubuntu, ctx).steps.find(
      (st) => st.argv[1] === 'update',
    )!;
    expect(update.argv).toContain('--allow-releaseinfo-change');
    expect(update.argv.slice(0, 2)).toEqual(['apt-get', 'update']);
  });

  it('cron, Node.js, Python, Fail2ban: paket tetap dari katalog, layanan diaktifkan bila ada', () => {
    const install = (item: 'cron' | 'nodejs' | 'python' | 'fail2ban') =>
      buildPlan({ item }, ubuntu, ctx).steps.find((s) => s.argv[1] === 'install')!.argv;
    expect(install('cron')).toContain('cron');
    expect(install('nodejs')).toEqual(expect.arrayContaining(['nodejs', 'npm']));
    expect(install('python')).toEqual(
      expect.arrayContaining(['python3', 'python3-venv', 'python3-pip']),
    );
    expect(install('fail2ban')).toContain('fail2ban');
    expect(buildPlan({ item: 'cron' }, ubuntu, ctx).steps.at(-1)!.argv).toEqual([
      'systemctl',
      'enable',
      '--now',
      'cron',
    ]);
  });

  it('PHP: hanya versi yang ditemukan di repositori VM, format ketat', () => {
    for (const v of ['8.3; rm -rf /', '$(id)', '8.9', '8', '', '../../x', "8.3'"]) {
      expect(() => buildPlan({ item: 'php', version: v }, ubuntu, ctx), v).toThrow(AppError);
    }
    const p = buildPlan({ item: 'php', version: '8.2' }, ubuntu, ctx);
    const install = p.steps.find((s) => s.argv[1] === 'install')!;
    expect(install.argv).toContain('php8.2-fpm');
    expect(install.argv).toContain('php8.2-mbstring');
    expect(install.env).toMatchObject({ DEBIAN_FRONTEND: 'noninteractive' });
    expect(p.steps.at(-1)!.argv).toEqual(['systemctl', 'enable', '--now', 'php8.2-fpm']);
  });

  it('ekstensi opsional divalidasi daftar dan ketersediaan', () => {
    expect(() =>
      buildPlan({ item: 'php', version: '8.3', extensions: ['evil; id'] }, ubuntu, ctx),
    ).toThrow(/tidak ada di daftar/);
    expect(() =>
      buildPlan({ item: 'php', version: '8.3', extensions: ['redis'] }, ubuntu, {
        ...ctx,
        phpOptionalAvailable: new Set(),
      }),
    ).toThrow(/tidak tersedia/);
    const p = buildPlan({ item: 'php', version: '8.3', extensions: ['redis'] }, ubuntu, {
      ...ctx,
      phpOptionalAvailable: new Set(['redis']),
    });
    expect(p.steps.find((s) => s.argv[1] === 'install')!.argv).toContain('php8.3-redis');
  });

  it('PostgreSQL hanya versi yang tersedia', () => {
    expect(() => buildPlan({ item: 'postgresql', version: '99' }, ubuntu, ctx)).toThrow(AppError);
    expect(() => buildPlan({ item: 'postgresql', version: '16; id' }, ubuntu, ctx)).toThrow(
      AppError,
    );
    expect(buildPlan({ item: 'postgresql', version: '16' }, ubuntu, ctx).verifyPackages).toEqual([
      'postgresql-16',
    ]);
  });

  it('repositori PHP: sumber resmi deb.sury.org untuk Ubuntu maupun Debian, PPA lama dilepas dulu', () => {
    for (const [os, codename] of [
      [ubuntu, 'noble'],
      [debian, 'bookworm'],
    ] as const) {
      const steps = buildPlan({ item: 'php-repo' }, os, ctx).steps;
      // Sumber lama dibuang SEBELUM apt-get update pertama.
      expect(steps[0]!.argv).toEqual(['sh', '-c', REMOVE_OLD_PHP_SOURCES]);
      expect(steps[1]!.argv[1]).toBe('update');
      expect(steps.some((s) => s.argv.join(' ').includes('ppa:'))).toBe(false);
      const write = steps.at(-1)!;
      expect(write.argv).toEqual(['sh', '-c', PHP_REPO_SCRIPT]);
      expect(write.stdin).toBe(
        `Types: deb\nURIs: https://packages.sury.org/php/\nSuites: ${codename}\nComponents: main\nSigned-By: /usr/share/keyrings/debsuryorg-archive-keyring.gpg\n`,
      );
      // Berkas paket kunci tidak diunduh ke /tmp.
      expect(steps.some((s) => s.argv.some((a) => a.startsWith('/tmp/')))).toBe(false);
    }
    expect(() => buildPlan({ item: 'php-repo' }, { ...debian, codename: 'x; id' }, ctx)).toThrow(
      /Codename/,
    );
  });

  it('repositori PHP gagal bila versi tidak bertambah, dan sumbernya dibuang lagi', () => {
    expect(PHP_REPO_SCRIPT).toContain('-ge 2');
    expect(PHP_REPO_SCRIPT).toContain('rm -f "$f"');
    expect(PHP_REPO_SCRIPT).toContain('exit 1');
    // Pola yang dihapus hanya milik PPA ondrej/php dan php.list buatan panel.
    expect(REMOVE_OLD_PHP_SOURCES).toContain('ondrej-ubuntu-php-*.sources');
    expect(REMOVE_OLD_PHP_SOURCES).not.toMatch(/rm [^;]*\s\*(\s|$)/);
  });

  it('semua perintah adalah argv tetap; skrip composer statis dan memverifikasi checksum', () => {
    expect(COMPOSER_SCRIPT).toContain('hash_file');
    expect(COMPOSER_SCRIPT).toContain('composer.github.io/installer.sig');
    const p = buildPlan({ item: 'composer' }, debian, ctx);
    expect(p.steps[1]!.argv).toEqual(['sh', '-s']);
  });
});
