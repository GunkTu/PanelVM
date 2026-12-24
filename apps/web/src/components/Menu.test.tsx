import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DropdownMenu, RowActions } from './Menu';
import { ThemeToggle } from './ThemeToggle';

describe('DropdownMenu', () => {
  it('terbuka lewat klik, memusatkan fokus ke item pertama, dan memanggil aksi lalu menutup', () => {
    const onSelect = vi.fn();
    render(
      <DropdownMenu
        label="Aksi situs"
        items={[
          { key: 'a', label: 'Edit', onSelect },
          { key: 'b', label: 'Hapus', danger: true, onSelect: vi.fn() },
        ]}
      />,
    );
    expect(screen.queryByRole('menu')).toBeNull();
    const trigger = screen.getByRole('button', { name: 'Aksi situs' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keyboard: panah berpindah (melingkar), Escape menutup dan mengembalikan fokus ke pemicu', () => {
    render(
      <DropdownMenu
        label="Aksi"
        items={[
          { key: 'a', label: 'Satu', onSelect: vi.fn() },
          { key: 'b', label: 'Dua', disabled: true, onSelect: vi.fn() },
          { key: 'c', label: 'Tiga', onSelect: vi.fn() },
        ]}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Aksi' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Satu' }));
    fireEvent.keyDown(menu, { key: 'ArrowDown' }); // item "Dua" nonaktif dilewati
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Tiga' }));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Satu' }));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Tiga' }));
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('menutup saat klik di luar; item hidden tidak ditampilkan; tanpa item tidak merender apa pun', () => {
    const { container, rerender } = render(
      <DropdownMenu
        label="Aksi"
        items={[
          { key: 'a', label: 'Tampil', onSelect: vi.fn() },
          { key: 'b', label: 'Sembunyi', hidden: true, onSelect: vi.fn() },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Aksi' }));
    expect(screen.queryByRole('menuitem', { name: 'Sembunyi' })).toBeNull();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    rerender(<DropdownMenu label="Aksi" items={[{ key: 'x', label: 'x', hidden: true }]} />);
    expect(container.querySelector('button')).toBeNull();
  });

  it('RowActions: aksi utama tampil langsung, sisanya di menu dengan nama baris', () => {
    render(
      <RowActions
        label="toko.contoh.com"
        primary={<button>Buka</button>}
        items={[{ key: 'a', label: 'Cek port', onSelect: vi.fn() }]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Buka' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Aksi lainnya untuk toko.contoh.com' }));
    expect(screen.getByRole('menuitem', { name: 'Cek port' })).toBeTruthy();
  });
});

describe('ThemeToggle', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
  });

  it('memilih Gelap memasang kelas dark di <html> dan menyimpannya; Terang melepasnya', () => {
    render(<ThemeToggle />);
    fireEvent.click(screen.getByRole('button', { name: /Tema tampilan/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Gelap' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('panelvm-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: /Tema tampilan/ }));
    expect(screen.getByRole('menuitemradio', { name: 'Gelap' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Terang' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('panelvm-theme')).toBe('light');
  });
});
