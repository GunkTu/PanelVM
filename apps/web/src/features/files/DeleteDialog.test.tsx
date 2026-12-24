import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeleteDialog } from './DeleteDialog';

function setup(names: string[] | null, firstIsDir = false) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <DeleteDialog
      names={names}
      firstIsDir={firstIsDir}
      retentionDays={30}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  return { onConfirm, onCancel };
}
const moveBtn = () => screen.getByRole('button', { name: 'Pindahkan ke Sampah' });
const permanentCheck = () => screen.getByLabelText(/Hapus permanen/) as HTMLInputElement;

describe('DeleteDialog', () => {
  afterEach(cleanup);

  it('tertutup bila tidak ada item', () => {
    setup(null);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('bawaan: memindah ke Tempat Sampah tanpa mengetik apa pun, dan menyebut masa simpan', () => {
    const { onConfirm } = setup(['laporan.txt']);
    expect(screen.getByText(/Tempat Sampah/, { selector: 'b' })).toBeTruthy();
    expect(screen.getByText(/selama 30 hari/)).toBeTruthy();
    expect(screen.getByText(/Ruang disk baru lega/)).toBeTruthy();
    expect(screen.queryByLabelText(/Ketik/)).toBeNull();
    fireEvent.click(moveBtn());
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  it('hapus permanen satu file: cukup dicentang lalu dikonfirmasi', () => {
    const { onConfirm } = setup(['laporan.txt']);
    fireEvent.click(permanentCheck());
    expect(screen.queryByRole('button', { name: 'Pindahkan ke Sampah' })).toBeNull();
    expect(screen.queryByLabelText(/Ketik/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus permanen' }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('hapus permanen folder: harus mengetik nama folder persis', () => {
    const { onConfirm } = setup(['situs'], true);
    fireEvent.click(permanentCheck());
    const btn = screen.getByRole('button', { name: 'Hapus permanen' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Ketik "situs"/), { target: { value: 'situ' } });
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Ketik "situs"/), { target: { value: 'situs' } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('hapus permanen banyak item: ketik "hapus"; mencentang ulang mengosongkan isian', () => {
    setup(['a', 'b', 'c']);
    expect(screen.getByText('Hapus 3 item')).toBeTruthy();
    fireEvent.click(permanentCheck());
    fireEvent.change(screen.getByLabelText(/Ketik "hapus"/), { target: { value: 'hapus' } });
    fireEvent.click(permanentCheck()); // kembali ke Tempat Sampah
    fireEvent.click(permanentCheck());
    expect((screen.getByLabelText(/Ketik "hapus"/) as HTMLInputElement).value).toBe('');
    expect(
      (screen.getByRole('button', { name: 'Hapus permanen' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('Batal memanggil onCancel', () => {
    const { onCancel, onConfirm } = setup(['a']);
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
