import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiModule from '../../lib/api';
import type { Modules, Vm } from '../../lib/types';
import * as auth from '../auth/AuthContext';
import { buildSteps } from './steps';
import { TourHost } from './TourHost';

const modules: Modules = {
  terminal: true,
  files: true,
  database: true,
  monitoring: true,
  services: true,
  software: true,
  sites: true,
  previews: true,
};
const vm = { id: 'v1', name: 'vm-teman', status: 'online', modules } as Vm;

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
  tourDone: false,
};

const asUser = (over: Partial<Omit<typeof user, 'role'> & { role: 'admin' | 'client' }> = {}) =>
  vi
    .spyOn(auth, 'useMe')
    .mockReturnValue({ stage: 'active', csrfToken: 't', user: { ...user, ...over } });

function Where() {
  const l = useLocation();
  return <p data-testid="where">{`${l.pathname}${l.search}`}</p>;
}
function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>ulang</button>
      <TourHost open={open} onOpenChange={setOpen} vmId={undefined} setMenuOpen={() => {}} />
      <Where />
    </>
  );
}

/** Tiruan jendela "Info pembaruan" yang bisa ditutup. */
function Announcement() {
  const [open, setOpen] = useState(true);
  return open ? (
    <div role="dialog" aria-label="Info pembaruan">
      <button onClick={() => setOpen(false)}>Mengerti</button>
    </div>
  ) : null;
}

const setup = (extra?: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/vms']}>
        {extra}
        <Harness />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const wait = { timeout: 3000 };
const dialog = () => screen.queryByRole('dialog', { name: /Selamat datang/ });

describe('tutorial pengenalan', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(apiModule, 'api').mockImplementation(((url: string) =>
      Promise.resolve(
        url === '/api/vms' ? { items: [vm] } : { ok: true },
      )) as typeof apiModule.api);
  });
  afterEach(cleanup);

  it('terbuka sendiri untuk client baru; lanjut, sebelumnya, lalu lewati dicatat di server', async () => {
    asUser();
    setup();
    await waitFor(() => expect(dialog()).toBeTruthy(), wait);
    expect((screen.getByRole('button', { name: 'Sebelumnya' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Lanjut' }));
    expect(screen.getByRole('dialog', { name: 'VM Saya' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sebelumnya' }));
    expect(dialog()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lewati' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(apiModule.api).toHaveBeenCalledWith('/api/auth/tour', { method: 'POST', body: {} }),
    );
  });

  it('membawa pengguna ke halaman Deploy Otomatis dan selesai di langkah terakhir', async () => {
    asUser();
    setup();
    await waitFor(() => expect(dialog()).toBeTruthy(), wait);
    while (!screen.queryByRole('dialog', { name: '1. Beri nama proyek' }))
      fireEvent.click(screen.getByRole('button', { name: 'Lanjut' }));
    expect(screen.getByTestId('where').textContent).toBe('/vms/v1/websites?tab=auto');
    while (screen.queryByRole('button', { name: 'Lanjut' }))
      fireEvent.click(screen.getByRole('button', { name: 'Lanjut' }));
    expect(screen.queryByRole('button', { name: 'Lewati' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Selesai' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tidak terbuka sendiri untuk yang sudah melihat atau admin, tetapi bisa diulang', async () => {
    for (const over of [{ tourDone: true }, { role: 'admin' as const }]) {
      asUser(over);
      setup();
      await new Promise((r) => setTimeout(r, 700));
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'ulang' }));
      await waitFor(() => expect(dialog()).toBeTruthy(), wait);
      cleanup();
    }
  });

  it('menunggu jendela lain ditutup dulu, dan Escape melewati', async () => {
    asUser();
    setup(<Announcement />);
    await new Promise((r) => setTimeout(r, 900));
    expect(dialog()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mengerti' }));
    await waitFor(() => expect(dialog()).toBeTruthy(), wait);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog()).toBeNull();
  });

  it('langkah mengikuti modul yang aktif, dan tetap masuk akal tanpa VM', () => {
    const ids = (v: Vm | null) => buildSteps(v).map((s) => s.id);
    expect(ids(null)).toEqual(['welcome', 'vms', 'done']);
    const noWeb = { ...vm, modules: { ...modules, sites: false, database: false } };
    expect(ids(noWeb)).not.toContain('name');
    expect(ids(noWeb)).not.toContain('database');
    expect(ids(vm)).toEqual(expect.arrayContaining(['software', 'name', 'source', 'analyze']));
    for (const s of buildSteps(vm)) expect(s.path ?? '/vms').toMatch(/^\/vms/);
  });
});
