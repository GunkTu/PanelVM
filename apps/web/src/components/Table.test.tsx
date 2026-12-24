import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SearchInput, Table, TableToolbar } from './Table';

interface Row {
  id: string;
  name: string;
}
const cols = [
  { header: 'Nama', render: (r: Row) => r.name },
  { header: 'Aksi', align: 'right' as const, shrink: true, render: () => <button>Buka</button> },
];

describe('Table', () => {
  it('kolom aksi rata kanan dan dipepatkan; pesan kosong berbeda untuk data kosong vs hasil saringan kosong', () => {
    const { rerender } = render(
      <Table
        columns={cols}
        rows={[{ id: '1', name: 'satu' }]}
        rowKey={(r) => r.id}
        emptyMessage="Belum ada data."
      />,
    );
    const th = screen.getByRole('columnheader', { name: 'Aksi' });
    expect(th.className).toContain('text-right');
    expect(th.className).toContain('whitespace-nowrap');

    rerender(
      <Table columns={cols} rows={[]} rowKey={(r) => r.id} emptyMessage="Belum ada data." />,
    );
    expect(screen.getByText('Belum ada data.')).toBeTruthy();

    rerender(
      <Table
        columns={cols}
        rows={[]}
        filtered
        rowKey={(r) => r.id}
        emptyMessage="Belum ada data."
        noMatchMessage="Tidak cocok."
      />,
    );
    expect(screen.queryByText('Belum ada data.')).toBeNull();
    expect(screen.getByText('Tidak cocok.')).toBeTruthy();
  });
});

describe('SearchInput', () => {
  function Harness({ onChange }: { onChange: (v: string) => void }) {
    const [v, setV] = useState('');
    return (
      <TableToolbar summary="2 dari 5">
        <SearchInput
          label="Cari pengguna"
          value={v}
          onChange={(x) => {
            setV(x);
            onChange(x);
          }}
        />
      </TableToolbar>
    );
  }

  it('punya label aksesibel, tombol hapus hanya muncul saat ada isi, dan ringkasan dibacakan sebagai status', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const box = screen.getByLabelText('Cari pengguna') as HTMLInputElement;
    expect(screen.queryByRole('button', { name: 'Hapus pencarian' })).toBeNull();
    fireEvent.change(box, { target: { value: 'budi' } });
    expect(onChange).toHaveBeenLastCalledWith('budi');
    fireEvent.click(screen.getByRole('button', { name: 'Hapus pencarian' }));
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(box.value).toBe('');
    expect(screen.getByRole('status').textContent).toBe('2 dari 5');
  });
});
