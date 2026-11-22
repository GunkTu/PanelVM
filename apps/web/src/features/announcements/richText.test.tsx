import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseBody, parseInline, RichText } from './richText';

describe('parseBody', () => {
  it('judul, daftar, dan paragraf', () => {
    expect(parseBody('## Baru\n- satu\n- dua\n\nHalo dunia\nlanjut baris\n\n* tiga')).toEqual([
      { type: 'h', text: 'Baru' },
      { type: 'ul', items: ['satu', 'dua'] },
      { type: 'p', text: 'Halo dunia lanjut baris' },
      { type: 'ul', items: ['tiga'] },
    ]);
  });

  it('teks kosong dan akhir baris Windows', () => {
    expect(parseBody('')).toEqual([]);
    expect(parseBody('- a\r\n- b')).toEqual([{ type: 'ul', items: ['a', 'b'] }]);
  });
});

describe('parseInline', () => {
  it('tebal berpasangan; tanda tunggal dibiarkan', () => {
    expect(parseInline('ada **fitur** baru')).toEqual([
      { text: 'ada ', bold: false },
      { text: 'fitur', bold: true },
      { text: ' baru', bold: false },
    ]);
    expect(parseInline('2 ** 3 tanpa pasangan')).toEqual([
      { text: '2 ** 3 tanpa pasangan', bold: false },
    ]);
  });
});

describe('RichText', () => {
  it('tag HTML yang diketik tampil sebagai teks, bukan dieksekusi', () => {
    const { container } = render(<RichText text={'<script>alert(1)</script> dan <b>tebal</b>'} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
  });
});
