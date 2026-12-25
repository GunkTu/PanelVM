import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import * as auth from '../auth/AuthContext';
import { LoginPage } from '../auth/LoginPage';
import { GooglePrompt } from './GooglePrompt';

const user = {
  id: 'u1',
  email: 'teman@contoh.com',
  role: 'client' as const,
  status: 'active' as const,
  totpEnabled: true,
  createdAt: 1,
  lastLoginAt: 1,
  maxSites: 3,
  googleLinked: false,
  googleEmail: null,
  tourDone: true,
};

let enabled = true;

function setup(ui: React.ReactNode, path = '/vms') {
  vi.spyOn(apiModule, 'api').mockImplementation(((url: string) => {
    if (url === '/api/auth/google/config') return Promise.resolve({ enabled });
    return Promise.reject(new apiModule.ApiError(401, 'unauthorized', 'belum masuk'));
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const asUser = (over: Partial<Omit<typeof user, 'role'> & { role: 'admin' | 'client' }> = {}) =>
  vi
    .spyOn(auth, 'useMe')
    .mockReturnValue({ stage: 'active', csrfToken: 't', user: { ...user, ...over } });

const banner = () => screen.queryByRole('region', { name: 'Sambungkan akun Google' });

describe('login Google di web', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    enabled = true;
  });
  afterEach(cleanup);

  it('tombol Google di halaman masuk hanya ada bila diaktifkan server', async () => {
    setup(<LoginPage />, '/login');
    expect(await screen.findByRole('button', { name: 'Masuk dengan Google' })).toBeTruthy();
    cleanup();
    enabled = false;
    setup(<LoginPage />, '/login');
    await waitFor(() => expect(apiModule.api).toHaveBeenCalledWith('/api/auth/google/config'));
    expect(screen.queryByRole('button', { name: 'Masuk dengan Google' })).toBeNull();
  });

  it('menjelaskan penolakan dari Google dan mengabaikan kode asing', async () => {
    setup(<LoginPage />, '/login?google=unlinked');
    expect((await screen.findByRole('alert')).textContent).toContain('belum tersambung');
    cleanup();
    setup(<LoginPage />, '/login?google=constructor');
    await screen.findByRole('button', { name: 'Masuk dengan Google' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('client yang belum tersambung diajak; "Nanti saja" diingat', async () => {
    asUser();
    setup(<GooglePrompt />);
    await waitFor(() => expect(banner()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Nanti saja' }));
    expect(banner()).toBeNull();
    cleanup();
    setup(<GooglePrompt />);
    await waitFor(() => expect(apiModule.api).toHaveBeenCalled());
    expect(banner()).toBeNull();
  });

  it.each([
    ['sudah tersambung', { googleLinked: true }],
    ['admin', { role: 'admin' as const }],
  ])('tidak mengajak bila %s', async (_n, over) => {
    asUser(over);
    setup(<GooglePrompt />);
    await waitFor(() => expect(apiModule.api).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(banner()).toBeNull();
  });
});
