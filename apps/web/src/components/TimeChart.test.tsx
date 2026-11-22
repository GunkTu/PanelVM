import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { niceMax, TimeChart } from './TimeChart';

describe('niceMax', () => {
  it('membulatkan ke 1, 2, 5 x 10^n dan tahan nilai aneh', () => {
    expect(niceMax(0.7)).toBe(1);
    expect(niceMax(1.3)).toBe(2);
    expect(niceMax(3.2)).toBe(5);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(120)).toBe(200);
    expect(niceMax(0)).toBe(1);
    expect(niceMax(NaN)).toBe(1);
    expect(niceMax(-5)).toBe(1);
  });
});

describe('TimeChart', () => {
  const series = [{ key: 'a', label: 'Seri A', color: '#000' }];

  it('menampilkan pesan kosong bila tidak ada titik', () => {
    render(
      <TimeChart
        label="Uji"
        points={[]}
        series={series}
        format={String}
        emptyText="Belum ada data."
      />,
    );
    expect(screen.getByText('Belum ada data.')).toBeTruthy();
  });

  it('menggambar grafik dengan legenda dan label akses', () => {
    render(
      <TimeChart
        label="Grafik uji"
        points={[
          { ts: 1000, a: 1 },
          { ts: 2000, a: null },
          { ts: 3000, a: 3 },
        ]}
        series={series}
        format={(v) => `${v}x`}
      />,
    );
    expect(screen.getByRole('img', { name: 'Grafik uji' })).toBeTruthy();
    expect(screen.getByText('Seri A')).toBeTruthy();
  });
});
