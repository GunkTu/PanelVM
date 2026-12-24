import { describe, expect, it } from 'vitest';
import {
  domainProblem,
  envProblem,
  gitProblem,
  filesLink,
  isSecretKey,
  keepProblem,
  nameProblem,
  normalizeKeep,
  projectTab,
  resultTab,
} from './autoDeployApi';

describe('validasi formulir (sama dengan server)', () => {
  it('nama proyek', () => {
    for (const ok of ['toko', 'toko-saya', 'a1', 'api-2024'])
      expect(nameProblem(ok), ok).toBeNull();
    for (const bad of ['', 'a', 'Toko', '1toko', 'toko saya', 'toko_saya', 'x'.repeat(32), '../x'])
      expect(nameProblem(bad), bad).not.toBeNull();
  });

  it('domain boleh kosong; selain itu harus domain valid huruf kecil', () => {
    expect(domainProblem('')).toBeNull();
    expect(domainProblem('blog.contoh.com')).toBeNull();
    expect(domainProblem('toko.local')).toBeNull();
    for (const bad of ['http://x.com', 'Blog.com', 'a b.com', 'x.com/path', 'x;id.com', 'blog'])
      expect(domainProblem(bad), bad).not.toBeNull();
  });

  it('URL Git hanya https tanpa kredensial dan branch aman', () => {
    expect(gitProblem('https://github.com/acme/proyek.git', 'main')).toBeNull();
    expect(gitProblem('http://github.com/acme/proyek.git', 'main')).not.toBeNull();
    expect(gitProblem('https://user:pw@github.com/acme/p.git', 'main')).not.toBeNull();
    expect(gitProblem('https://github.com/acme/p;id', 'main')).not.toBeNull();
    expect(gitProblem('https://github.com/acme/p.git', '-x')).not.toBeNull();
    expect(gitProblem('https://github.com/acme/p.git', 'rilis/1.0')).toBeNull();
  });

  it('variabel lingkungan: nama valid, tanpa duplikat, tanpa baris baru; baris kosong diabaikan', () => {
    expect(envProblem([])).toBeNull();
    expect(envProblem([{ key: '', value: '' }])).toBeNull();
    expect(envProblem([{ key: 'API_KEY', value: 'x' }])).toBeNull();
    expect(envProblem([{ key: '1A', value: 'x' }])).toMatch(/tidak valid/);
    expect(envProblem([{ key: 'A B', value: 'x' }])).toMatch(/tidak valid/);
    expect(
      envProblem([
        { key: 'A', value: '1' },
        { key: 'A', value: '2' },
      ]),
    ).toMatch(/dua kali/);
    expect(envProblem([{ key: 'A', value: 'x\nB=1' }])).toMatch(/baris baru/);
    expect(envProblem([{ key: 'A', value: 'x'.repeat(501) }])).toMatch(/maksimal 500/);
  });

  it('nilai rahasia disamarkan, nilai biasa tidak', () => {
    for (const k of ['API_KEY', 'DB_PASSWORD', 'JWT_SECRET', 'GITHUB_TOKEN', 'STRIPE_KEY'])
      expect(isSecretKey(k), k).toBe(true);
    for (const k of ['GREETING', 'APP_NAME', 'LOG_LEVEL']) expect(isSecretKey(k), k).toBe(false);
  });

  it('hasil deploy dibuka di tab yang sesuai', () => {
    expect(resultTab('node-server')).toBe('node');
    expect(resultTab('python')).toBe('python');
    for (const f of ['php', 'static', 'node-static', 'unknown'] as const)
      expect(resultTab(f)).toBe('php');
  });

  it('proyek yang ada dikelola di tab yang sesuai', () => {
    expect(projectTab('node')).toBe('node');
    expect(projectTab('python')).toBe('python');
    for (const f of ['laravel', 'php', 'static'] as const) expect(projectTab(f)).toBe('php');
  });

  it('tautan File Manager: jalur di-encode, dengan atau tanpa berkas yang langsung dibuka', () => {
    expect(filesLink('vm1', '/var/www/toko.contoh.com')).toBe(
      '/vms/vm1/files?path=%2Fvar%2Fwww%2Ftoko.contoh.com',
    );
    expect(filesLink('vm1', '/var/www/a b', '/var/www/a b/.env')).toBe(
      '/vms/vm1/files?path=%2Fvar%2Fwww%2Fa%20b&edit=%2Fvar%2Fwww%2Fa%20b%2F.env',
    );
    expect(filesLink('vm1', '/srv/x', null)).toBe('/vms/vm1/files?path=%2Fsrv%2Fx');
  });
});

describe('berkas yang dilindungi saat pembaruan (sama dengan server)', () => {
  it('jalur relatif dirapikan: awalan ./ dan garis miring akhir dibuang', () => {
    expect(normalizeKeep('includes/koneksi.php')).toBe('includes/koneksi.php');
    expect(normalizeKeep('./uploads/')).toBe('uploads');
    expect(normalizeKeep('  ././config.php  ')).toBe('config.php');
    expect(normalizeKeep('.htaccess')).toBe('.htaccess');
    expect(normalizeKeep('data/app-v2.sqlite')).toBe('data/app-v2.sqlite');
    expect(keepProblem('uploads')).toBeNull();
  });

  it('menolak jalur berbahaya atau membingungkan', () => {
    const bad = [
      '',
      '   ',
      '.',
      '..',
      '../etc/passwd',
      'a/../../b',
      '/etc/passwd',
      '~/x',
      'a b.php',
      'data/*.db',
      'a;rm -rf x',
      'a\\b',
      '$(id)',
      'x\ny',
      '.git',
      '.git/config',
      'a/b/c/d/e/f/g', // 7 tingkat
      'x'.repeat(201),
      `${'y'.repeat(101)}.php`, // satu segmen terlalu panjang
    ];
    for (const raw of bad) {
      expect(normalizeKeep(raw), JSON.stringify(raw)).toBeNull();
      expect(keepProblem(raw), JSON.stringify(raw)).toMatch(/Jalur tidak valid/);
    }
  });

  it('batas tingkat folder: 6 boleh', () => {
    expect(normalizeKeep('a/b/c/d/e/f')).toBe('a/b/c/d/e/f');
  });
});
