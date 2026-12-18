import { describe, expect, it } from 'vitest';
import {
  LARAVEL_CHECK_SCRIPT,
  LARAVEL_SETUP_KEYS,
  laravelChecklist,
  laravelSetupSteps,
  parseLaravelCheck,
} from '../src/modules/sites/deploy.js';

const ALL = ['app', 'env', 'deps', 'key', 'database', 'storage', 'optimize'] as const;
const out = (on: string[]) => ALL.map((k) => `${k}=${on.includes(k) ? 1 : 0}`).join('\n');

describe('Siapkan Laravel: pemeriksaan dan urutan', () => {
  it('parseLaravelCheck membaca flag dan mengabaikan baris asing', () => {
    const f = parseLaravelCheck(`${out(['app', 'env'])}\nbash: peringatan\nkey=2\nevil=1`);
    expect(f).toMatchObject({ app: true, env: true, deps: false, key: false });
    expect(parseLaravelCheck('')).toMatchObject({ app: false, env: false });
  });

  it('skrip pemeriksa statis dan baca-saja (tanpa tulis/hapus)', () => {
    expect(LARAVEL_CHECK_SCRIPT).not.toMatch(/\brm\b|>\s*\w|\bchmod\b|\bsudo\b/);
    expect(LARAVEL_CHECK_SCRIPT).not.toContain('${');
  });

  it('checklist mengikuti urutan baku dan menandai status', () => {
    const list = laravelChecklist(parseLaravelCheck(out(['app', 'env', 'deps'])));
    expect(list.map((s) => s.key)).toEqual([...LARAVEL_SETUP_KEYS]);
    const by = Object.fromEntries(list.map((s) => [s.key, s]));
    expect(by.env!.state).toBe('done');
    expect(by.key!.state).toBe('todo');
    expect(by.database!.runnable).toBe(false);
    expect(by.migrate!.state).toBe('manual');
    expect(by.seed!.state).toBe('manual');
  });

  it('langkah job selalu berurutan baku walau pilihan diacak, ditutup owner+izin+reload', () => {
    const steps = laravelSetupSteps('blog.contoh.com', '8.3', [
      'optimize',
      'migrate',
      'key',
      'env',
    ]);
    const titles = steps.map((s) => s.title);
    const idx = (re: RegExp) => titles.findIndex((t) => re.test(t));
    expect(idx(/\.env/)).toBeLessThan(idx(/APP_KEY/));
    expect(idx(/APP_KEY/)).toBeLessThan(idx(/migrasi/));
    expect(idx(/migrasi/)).toBeLessThan(idx(/Cache/));
    expect(titles.at(-1)).toMatch(/PHP-FPM 8\.3/);
    expect(titles.some((t) => /Composer/.test(t))).toBe(false);
  });
});
