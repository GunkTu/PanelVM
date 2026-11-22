import { describe, expect, it } from 'vitest';
import { EDIT_LIMIT_BYTES, filenameFromUrl, isArchiveName, kindOf } from './fileTypes';

const f = (name: string, size = 100, type: 'dir' | 'file' = 'file') => ({ name, size, type });

describe('kindOf', () => {
  it('folder, gambar, arsip, biner, dan teks', () => {
    expect(kindOf(f('www', 0, 'dir'))).toBe('dir');
    expect(kindOf(f('foto.PNG'))).toBe('image');
    expect(kindOf(f('situs.tar.gz'))).toBe('archive');
    expect(kindOf(f('data.zip'))).toBe('archive');
    expect(kindOf(f('laporan.pdf'))).toBe('binary');
    expect(kindOf(f('lagu.mp3'))).toBe('binary');
    expect(kindOf(f('log.gz'))).toBe('binary');
    expect(kindOf(f('index.php'))).toBe('text');
    expect(kindOf(f('.env'))).toBe('text');
    expect(kindOf(f('Makefile'))).toBe('text');
    expect(kindOf(f('logo.svg'))).toBe('text');
  });

  it('file teks yang terlalu besar ditawari unduh, bukan dibuka di editor', () => {
    expect(kindOf(f('besar.log', EDIT_LIMIT_BYTES))).toBe('text');
    expect(kindOf(f('besar.log', EDIT_LIMIT_BYTES + 1))).toBe('binary');
  });

  it('isArchiveName', () => {
    expect(isArchiveName('a.tgz')).toBe(true);
    expect(isArchiveName('a.txt')).toBe(false);
  });
});

describe('filenameFromUrl', () => {
  it('mengambil nama dari path, mengabaikan query dan Google Drive', () => {
    expect(filenameFromUrl('https://contoh.com/unduh/proyek.zip?token=1')).toBe('proyek.zip');
    expect(filenameFromUrl('https://contoh.com/a%20b.txt')).toBe('a b.txt');
    expect(filenameFromUrl('https://drive.google.com/file/d/abc/view')).toBe('');
    expect(filenameFromUrl('bukan url')).toBe('');
    expect(filenameFromUrl('https://contoh.com/')).toBe('');
  });
});
