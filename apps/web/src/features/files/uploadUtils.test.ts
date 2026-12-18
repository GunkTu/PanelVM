import { describe, expect, it } from 'vitest';
import {
  copyName,
  createSpeedMeter,
  formatEta,
  formatSpeed,
  resolveChoices,
  uniqueName,
} from './uploadUtils';

describe('nama salinan', () => {
  it('sama dengan aturan server', () => {
    expect(copyName('laporan.txt', 1)).toBe('laporan (salinan).txt');
    expect(copyName('laporan.txt', 2)).toBe('laporan (salinan 2).txt');
    expect(copyName('.env', 1)).toBe('.env (salinan)');
    expect(copyName('Makefile', 1)).toBe('Makefile (salinan)');
    expect(copyName('v1.2', 1, true)).toBe('v1.2 (salinan)');
  });

  it('uniqueName melewati nama yang sudah dipakai', () => {
    expect(uniqueName('a.txt', new Set(['b.txt']))).toBe('a.txt');
    expect(uniqueName('a.txt', new Set(['a.txt']))).toBe('a (salinan).txt');
    expect(uniqueName('a.txt', new Set(['a.txt', 'a (salinan).txt']))).toBe('a (salinan 2).txt');
  });
});

describe('kecepatan unggah', () => {
  it('menghitung byte per detik dan menghaluskan lonjakan', () => {
    const m = createSpeedMeter();
    expect(m.sample(0, 1000)).toBe(0); // sampel pertama hanya titik awal
    expect(m.sample(1_000_000, 2000)).toBeCloseTo(1_000_000, -3);
    const after = m.sample(1_000_000 + 5_000_000, 3000); // lonjakan 5 MB/dtk
    expect(after).toBeGreaterThan(1_000_000);
    expect(after).toBeLessThan(5_000_000);
  });

  it('abaikan sampel yang terlalu rapat; tidak pernah negatif', () => {
    const m = createSpeedMeter();
    m.sample(0, 1000);
    const s = m.sample(100, 1100); // 100 ms: diabaikan
    expect(s).toBe(0);
    expect(m.sample(0, 2500)).toBeGreaterThanOrEqual(0);
  });

  it('format kecepatan dan sisa waktu', () => {
    expect(formatSpeed(0)).toBe('-');
    expect(formatSpeed(2 * 1024 * 1024)).toBe('2.0 MB/dtk');
    expect(formatEta(100, 0)).toBe('');
    expect(formatEta(0, 100)).toBe('');
    expect(formatEta(500, 100)).toBe('5 dtk');
    expect(formatEta(100 * 130, 100)).toBe('2 mnt 10 dtk');
    expect(formatEta(100 * 3900, 100)).toBe('1 jam 5 mnt');
  });
});

describe('pilihan bentrok', () => {
  it('item tanpa bentrok baru; yang bentrok mengikuti pilihan, bawaan simpan keduanya', () => {
    const r = resolveChoices(['a', 'b', 'c'], new Set(['b', 'c']), { b: 'skip' });
    expect(r).toEqual([
      { name: 'a', action: 'new' },
      { name: 'b', action: 'skip' },
      { name: 'c', action: 'both' },
    ]);
  });
});
