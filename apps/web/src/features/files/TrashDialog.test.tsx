import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import type { TrashItem } from '../../lib/types';
import { TrashDialog } from './TrashDialog';

const DAY = 86_400_000;
const item = (over: Partial<TrashItem> = {}): TrashItem => ({
  id: '20261224-102030-aaaaaaaa',
  name: 'laporan.txt',
  originalPath: '/var/www/laporan.txt',
  kind: 'file',
  size: 2048,
  deletedAt: Date.now() - DAY,
  expiresAt: Date.now() + 29 * DAY,
  by: 'client',
  ...over,
});

function setup(items: TrashItem[], respond?: (path: string, body: unknown) => unknown) {
  const onChanged = vi.fn();
  const spy = vi.spyOn(apiModule, 'api').mockImplementation(((
    path: string,
    opts?: { body?: unknown },
  ) => {
    if (path.endsWith('/files/trash') && !opts?.body)
      return Promise.resolve({ items, retentionDays: 30 });
    const r = respond?.(path, opts?.body);
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(r ?? { ok: true, path: '/var/www/laporan.txt', count: items.length });
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <TrashDialog vmId="vm1" open onClose={vi.fn()} onChanged={onChanged} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { spy, onChanged };
}
const posts = (spy: ReturnType<typeof setup>['spy']) =>
  spy.mock.calls.filter(([, o]) => (o as { method?: string } | undefined)?.method === 'POST');

describe('TrashDialog', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('kosong: menjelaskan apa yang terjadi dan Kosongkan sampah nonaktif', async () => {
    setup([]);
    expect(await screen.findByText(/Tempat Sampah kosong/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: /Kosongkan sampah/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('menampilkan nama, folder asal, ukuran, siapa yang menghapus, dan sisa waktu', async () => {
    setup([
      item(),
      item({ id: '20261224-102031-bbbbbbbb', name: 'situs', kind: 'dir', size: null, by: 'admin' }),
    ]);
    expect(await screen.findByText('laporan.txt')).toBeTruthy();
    expect(screen.getAllByText('dari /var/www')).toHaveLength(2);
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy(); // ukuran folder tidak diketahui
    expect(screen.getByText('oleh Admin')).toBeTruthy();
    expect(screen.getByText('oleh Pemilik VM')).toBeTruthy();
    expect(screen.getAllByText(/28 hari/).length).toBeGreaterThan(0);
    expect(screen.getByText(/selama 30 hari/)).toBeTruthy();
  });

  it('Pulihkan memanggil server, memberi tahu halaman file, dan menampilkan toast', async () => {
    const { spy, onChanged } = setup([item()]);
    fireEvent.click(await screen.findByRole('button', { name: 'Pulihkan' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(posts(spy)[0]).toEqual([
      '/api/vms/vm1/files/trash/restore',
      { method: 'POST', body: { id: '20261224-102030-aaaaaaaa', onConflict: 'fail' } },
    ]);
    expect(await screen.findByText(/dipulihkan ke \/var\/www\/laporan\.txt/)).toBeTruthy();
  });

  it('nama bentrok: tidak menimpa; bertanya dulu lalu memulihkan dengan nama baru', async () => {
    let first = true;
    const { spy } = setup([item()], (path, body) => {
      if (
        path.endsWith('/restore') &&
        (body as { onConflict: string }).onConflict === 'fail' &&
        first
      ) {
        first = false;
        return new apiModule.ApiError(409, 'exists', 'Sudah ada "laporan.txt" di /var/www.');
      }
      return { ok: true, path: '/var/www/laporan (dipulihkan).txt', renamed: true };
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Pulihkan' }));
    const dlg = await screen.findByText('Nama sudah dipakai');
    expect(dlg).toBeTruthy();
    expect(screen.getByText(/tidak akan ditimpa/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pulihkan dengan nama baru' }));
    await waitFor(() => expect(posts(spy)).toHaveLength(2));
    expect((posts(spy)[1]![1] as { body: unknown }).body).toEqual({
      id: '20261224-102030-aaaaaaaa',
      onConflict: 'rename',
    });
    expect(await screen.findByText(/laporan \(dipulihkan\)\.txt/)).toBeTruthy();
  });

  it('kegagalan lain ditampilkan sebagai galat, tanpa dialog bentrok', async () => {
    setup(
      [item()],
      () => new apiModule.ApiError(422, 'command_failed', 'Panel gagal memulihkan item di VM.'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Pulihkan' }));
    expect(await screen.findByText(/Panel gagal memulihkan item/)).toBeTruthy();
    expect(screen.queryByText('Nama sudah dipakai')).toBeNull();
  });

  it('Hapus selamanya minta konfirmasi dulu', async () => {
    const { spy } = setup([item()]);
    fireEvent.click(await screen.findByRole('button', { name: /Aksi lainnya untuk laporan\.txt/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Hapus selamanya/ }));
    expect(posts(spy)).toHaveLength(0);
    const confirm = (await screen.findByText(/tidak bisa dipulihkan lagi/)).closest(
      '[role="dialog"]',
    )!;
    fireEvent.click(
      within(confirm as HTMLElement).getByRole('button', { name: 'Hapus selamanya' }),
    );
    await waitFor(() => expect(posts(spy)).toHaveLength(1));
    expect(posts(spy)[0]![0]).toBe('/api/vms/vm1/files/trash/purge');
  });

  it('Kosongkan sampah harus mengetik "kosongkan"', async () => {
    const { spy } = setup([item(), item({ id: '20261224-102031-bbbbbbbb', name: 'b' })]);
    await screen.findByText('laporan.txt'); // tombol baru aktif setelah daftar termuat
    fireEvent.click(await screen.findByRole('button', { name: /Kosongkan sampah/ }));
    const confirm = (await screen.findByLabelText(/Ketik "kosongkan"/)).closest(
      '[role="dialog"]',
    ) as HTMLElement;
    const btn = within(confirm).getByRole('button', { name: 'Kosongkan' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(within(confirm).getByLabelText(/Ketik "kosongkan"/), {
      target: { value: 'kosongkan' },
    });
    fireEvent.click(btn);
    await waitFor(() => expect(posts(spy)).toHaveLength(1));
    expect(posts(spy)[0]![0]).toBe('/api/vms/vm1/files/trash/empty');
  });
});
