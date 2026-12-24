import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiModule from '../../lib/api';
import { OverviewPage } from './OverviewPage';

const vm = {
  id: 'vm1',
  name: 'Darma',
  host: '10.0.0.5',
  sshPort: 22,
  sshUser: 'root',
  status: 'online',
  hostKeyFingerprint: 'SHA256:x',
  hostKeyApproved: true,
  modules: {
    terminal: true,
    files: true,
    database: false,
    monitoring: true,
    services: false,
    software: false,
    sites: false,
    previews: false,
  },
  createdAt: 1,
};

/** Pembacaan khas CT Proxmox: load average milik host (3.4) dibagi inti jatah CT (2), padahal CPU CT-nya sendiri sepi. */
const monitoring = (over: Record<string, unknown> = {}) => ({
  host: 'ct-darma',
  os: 'Debian GNU/Linux 12 (bookworm)',
  uptimeSeconds: 90_000,
  load: [3.4, 3.1, 2.8],
  cpus: 2,
  cpuPercent: 7,
  mem: { totalBytes: 2 ** 31, usedBytes: 2 ** 29, swapTotalBytes: 0, swapUsedBytes: 0 },
  disks: [{ mount: '/', totalBytes: 2 ** 34, usedBytes: 2 ** 32, percent: 25 }],
  net: { rxBps: 5222, txBps: 9626 },
  ...over,
});

function setup(mon: unknown) {
  vi.spyOn(apiModule, 'api').mockImplementation(((path: string) => {
    if (path.endsWith('/monitoring'))
      return mon instanceof Error ? Promise.reject(mon) : Promise.resolve(mon);
    if (path.includes('/monitoring/history')) return Promise.resolve({ points: [] });
    if (path === '/api/vms/vm1') return Promise.resolve(vm);
    return Promise.resolve({});
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/vms/vm1']}>
        <Routes>
          <Route path="/vms/:vmId" element={<OverviewPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Ringkasan: kartu sumber daya', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(cleanup);

  it('beban host di CT tidak lagi tampil sebagai gauge 100% maupun peringatan; CPU asli tetap terlihat', async () => {
    setup(monitoring());
    const cpu = await screen.findByRole('progressbar', { name: 'CPU' });
    expect(cpu.getAttribute('aria-valuenow')).toBe('7');

    // gauge "beban terhadap inti" (load / inti, selalu mentok 100% di CT) sudah tidak ada
    expect(screen.queryByText('Beban terhadap inti')).toBeNull();
    expect(screen.queryByRole('progressbar', { name: /Beban/ })).toBeNull();
    // tiga gauge nyata saja: CPU, Memori, Disk
    expect(screen.getAllByRole('progressbar')).toHaveLength(3);

    // peringatan berdasarkan load average yang menyesatkan juga sudah tidak ada
    expect(screen.queryByText(/melebihi jumlah inti/)).toBeNull();
    expect(screen.getByText(/Semua normal/)).toBeTruthy();
  });

  it('kartu Jaringan menampilkan kecepatan saat ini tanpa angka persen', async () => {
    setup(monitoring());
    const card = (await screen.findByText('Jaringan')).closest('.card') as HTMLElement;
    expect(within(card).getByText('5.1 KB/s')).toBeTruthy();
    expect(within(card).getByText('9.4 KB/s')).toBeTruthy();
    expect(within(card).queryByText(/%/)).toBeNull();
    expect(within(card).queryByRole('progressbar')).toBeNull();
  });

  it('CPU benar-benar tinggi tetap terlihat lewat gauge CPU', async () => {
    setup(monitoring({ cpuPercent: 96 }));
    const cpu = await screen.findByRole('progressbar', { name: 'CPU' });
    expect(cpu.getAttribute('aria-valuenow')).toBe('96');
  });

  it('data monitoring gagal dimuat: kartu menampilkan "Tidak ada data", bukan angka palsu', async () => {
    setup(new Error('SSH gagal'));
    expect(await screen.findAllByText('Tidak ada data', {}, { timeout: 5000 })).toHaveLength(4);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});
