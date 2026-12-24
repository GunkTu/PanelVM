import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { QuotaMeter } from './QuotaMeter';

afterEach(cleanup);

describe('QuotaMeter', () => {
  it('menampilkan terpakai dan batas sebagai angka, dengan bar yang sesuai', () => {
    render(<QuotaMeter label="Preview aktif" used={3} max={5} hint="Minta admin." />);
    expect(screen.getByText('3 / 5')).toBeTruthy();
    expect(screen.queryByText('penuh')).toBeNull();
    const bar = screen.getByRole('progressbar', { name: 'Preview aktif: 3 dari 5' });
    expect(bar.getAttribute('aria-valuenow')).toBe('60');
    expect(screen.getByText('Minta admin.')).toBeTruthy();
  });

  it('menandai penuh dengan teks (bukan hanya warna) saat terpakai mencapai batas', () => {
    render(<QuotaMeter label="Situs web" used={5} max={5} />);
    expect(screen.getByText('penuh')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
  });

  it('batas 0 dianggap penuh dan tidak membagi nol', () => {
    render(<QuotaMeter label="Situs web" used={0} max={0} />);
    expect(screen.getByText('0 / 0')).toBeTruthy();
    expect(screen.getByText('penuh')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
  });
});
