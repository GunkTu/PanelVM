import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import type { Preview } from '../../lib/types';
import { PreviewsPage } from './PreviewsPage';

const role = vi.hoisted(() => ({ value: 'client' as 'client' | 'admin' }));
vi.mock('../auth/AuthContext', () => ({
  useMe: () => ({ user: { id: 'u1', email: 'x@contoh.com', role: role.value } }),
}));

const preview = (i: number): Preview => ({
  id: `p${i}`,
  vmId: 'vm1',
  port: 3000 + i,
  label: `App ${i}`,
  hostHeader: null,
  access: 'public',
  url: `https://pv-app${i}.contoh.id`,
  createdAt: 1,
  expiresAt: Date.now() + 3_600_000,
  permanent: false,
  lastAccessAt: null,
  connections: 0,
});

function setup(count: number, maxPerVm: number) {
  vi.spyOn(apiModule, 'api').mockImplementation((() =>
    Promise.resolve({
      enabled: true,
      maxPerVm,
      items: Array.from({ length: count }, (_, i) => preview(i)),
    })) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter initialEntries={['/vms/vm1/previews']}>
          <Routes>
            <Route path="/vms/:vmId/previews" element={<PreviewsPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const createButton = () =>
  screen.getByRole('button', { name: /Buat preview/ }) as HTMLButtonElement;

describe('Preview Web: penghitung dan batas', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    role.value = 'client';
  });
  afterEach(cleanup);

  it('menampilkan jumlah preview aktif dari batas yang diatur admin, dan tombol Buat masih aktif', async () => {
    setup(3, 5);
    expect(await screen.findByText('3 / 5')).toBeTruthy();
    expect(screen.queryByText(/sudah tercapai/)).toBeNull();
    expect(createButton().disabled).toBe(false);
  });

  it('saat penuh: penghitung bertanda penuh, tombol dinonaktifkan, pesan menyebut angka dan langkah berikutnya', async () => {
    setup(5, 5);
    expect(await screen.findByText('5 / 5')).toBeTruthy();
    expect(screen.getByText('penuh')).toBeTruthy();
    expect(createButton().disabled).toBe(true);
    const msg = screen.getByText(/sudah tercapai/).textContent ?? '';
    expect(msg).toContain('5 dari 5');
    expect(msg).toContain('minta admin menaikkan "Batas situs"');
  });

  it('admin melihat petunjuk untuk menaikkan batas pemilik, bukan untuk meminta admin', async () => {
    role.value = 'admin';
    setup(3, 3);
    await screen.findByText('3 / 3');
    const msg = screen.getByText(/sudah tercapai/).textContent ?? '';
    expect(msg).toContain('Kelola Pengguna');
    expect(msg).not.toContain('minta admin');
  });
});
