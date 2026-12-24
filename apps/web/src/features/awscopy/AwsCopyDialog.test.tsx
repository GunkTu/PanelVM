import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import { AwsCopyDialog } from './AwsCopyDialog';
import { AwsCopyStatus } from './AwsCopyStatus';
import type { CopyPlan } from './awsCopyApi';

const awsInfo = (over: Partial<CopyPlan['aws']> = {}): CopyPlan['aws'] => ({
  configured: true,
  approved: true,
  reachable: true,
  siteExists: true,
  siteActive: false,
  activeDomains: [],
  error: null,
  ...over,
});

const plan = (over: Partial<CopyPlan> = {}): CopyPlan => ({
  source: {
    kind: 'site',
    id: 's1',
    title: 'toko.contoh.com',
    domain: 'toko.contoh.com',
    type: 'laravel',
    php: '8.3',
    docroot: 'public',
    start: '',
    webServer: 'nginx',
    rootPath: '/var/www/toko.contoh.com',
  },
  awsName: 'toko-contoh-com',
  envPresent: true,
  envDb: { engine: 'mysql', database: 'toko_db', username: 'u', host: '127.0.0.1' },
  dbEngine: { flavor: 'mariadb', version: '10.11.6', managed: true },
  databases: [{ name: 'toko_db', sizeBytes: 2048 }],
  fileBytes: 5_000_000,
  warnings: ['Folder vendor tidak ada.'],
  suggestion: { workers: true, database: { mode: 'auto' } },
  previous: null,
  aws: awsInfo(),
  ...over,
});

function setup(p: CopyPlan, onStarted = vi.fn()) {
  const spy = vi.spyOn(apiModule, 'api').mockImplementation(((
    path: string,
    opts?: { body?: unknown },
  ) => {
    if (path.includes('/aws-copy/plan')) return Promise.resolve(p);
    if (path.endsWith('/aws-copy') && opts?.body)
      return Promise.resolve({ id: 'job1', kind: 'aws_copy', title: 't', status: 'running' });
    return Promise.resolve({});
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter>
          <AwsCopyDialog
            open
            vmId="vm1"
            kind="site"
            id="s1"
            onClose={() => {}}
            onStarted={onStarted}
          />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { spy, onStarted };
}

describe('AwsCopyDialog', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('menampilkan hasil bacaan, peringatan, dan mengirim pilihan default (ikuti .env)', async () => {
    const { spy, onStarted } = setup(plan());
    expect(await screen.findByText('toko-contoh-com')).toBeTruthy();
    expect(screen.getByText('Folder vendor tidak ada.')).toBeTruthy();
    expect(screen.getByText(/salinan/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Salin ke AWS' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    const call = spy.mock.calls.find(([path]) => String(path).endsWith('/aws-copy'));
    expect(call?.[1]).toMatchObject({
      method: 'POST',
      body: {
        kind: 'site',
        id: 's1',
        database: { mode: 'auto' },
        extraDomains: [],
        workers: true,
      },
    });
    // Salinan biasa tidak boleh membawa field timpa/overwrite sama sekali.
    const body = call?.[1]?.body as Record<string, unknown>;
    expect('overwrite' in body).toBe(false);
  });

  it('situs lain aktif di AWS tetapi situs ini tidak: salin biasa, tanpa peringatan', async () => {
    const { spy, onStarted } = setup(
      plan({ aws: awsInfo({ siteActive: false, activeDomains: ['lain.contoh.com'] }) }),
    );
    await screen.findByText('toko-contoh-com');
    expect(screen.queryByText(/sedang melayani pengunjung di AWS/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Timpa data di AWS' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Salin ke AWS' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    const call = spy.mock.calls.find(([path]) => String(path).endsWith('/aws-copy'));
    expect('overwrite' in (call?.[1]?.body as Record<string, unknown>)).toBe(false);
  });

  it('situs ini aktif di AWS: peringatan, tombol biasa hilang, timpa mengirim overwrite=true', async () => {
    const { spy, onStarted } = setup(
      plan({ aws: awsInfo({ siteActive: true, activeDomains: ['toko.contoh.com'] }) }),
    );
    await screen.findByText('toko-contoh-com');
    expect(screen.getByText(/Situs ini sedang melayani pengunjung di AWS/)).toBeTruthy();
    expect(screen.getByText(/Menyalin menimpa data terbaru di AWS/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Salin ke AWS' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Batal' })).toBeTruthy();
    // Belum ada permintaan salin yang dikirim sebelum admin memilih.
    expect(spy.mock.calls.some(([path]) => String(path).endsWith('/aws-copy'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Timpa data di AWS' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    const call = spy.mock.calls.find(([path]) => String(path).endsWith('/aws-copy'));
    expect(call?.[1]).toMatchObject({
      method: 'POST',
      body: { kind: 'site', id: 's1', overwrite: true },
    });
  });

  it('situs aktif lalu Batal: tidak ada yang dikirim', async () => {
    const onClose = vi.fn();
    vi.spyOn(apiModule, 'api').mockImplementation(((path: string) =>
      Promise.resolve(
        path.includes('/aws-copy/plan') ? plan({ aws: awsInfo({ siteActive: true }) }) : {},
      )) as typeof apiModule.api);
    const spy = vi.mocked(apiModule.api);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <MemoryRouter>
            <AwsCopyDialog
              open
              vmId="vm1"
              kind="site"
              id="s1"
              onClose={onClose}
              onStarted={() => {}}
            />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await screen.findByText('toko-contoh-com');
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(onClose).toHaveBeenCalled();
    expect(spy.mock.calls.every(([path]) => String(path).includes('/aws-copy/plan'))).toBe(true);
  });

  it('status AWS tidak terbaca: dialog tetap terbuka dengan catatan, salin biasa tetap ada', async () => {
    setup(plan({ aws: awsInfo({ reachable: false, error: 'Server AWS tidak bisa dijangkau.' }) }));
    await screen.findByText('toko-contoh-com');
    expect(screen.getByText(/Status situs di AWS tidak bisa dibaca/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Salin ke AWS' })).toBeTruthy();
  });

  it('AWS belum diatur: tombol dinonaktifkan dan ada tautan ke pengaturan', async () => {
    setup(plan({ aws: awsInfo({ configured: false, approved: false, reachable: false }) }));
    await screen.findByText('toko-contoh-com');
    expect(
      (screen.getByRole('button', { name: 'Salin ke AWS' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByRole('link', { name: /pengaturan Server AWS/i }).getAttribute('href')).toBe(
      '/admin/aws',
    );
  });

  it('domain tambahan yang tidak valid menonaktifkan tombol', async () => {
    setup(plan());
    await screen.findByText('toko-contoh-com');
    fireEvent.change(screen.getByLabelText(/Domain tambahan/), {
      target: { value: 'bukan domain!' },
    });
    expect(
      (screen.getByRole('button', { name: 'Salin ke AWS' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('setelah database gagal: tawarkan salin tanpa data dan unduh dump (.sql.gz)', async () => {
    setup(
      plan({
        previous: {
          kind: 'site',
          id: 's1',
          dbChoice: { mode: 'auto' },
          lastAt: Date.now(),
          lastOk: false,
          failedStep: 'database',
          summary: null,
        },
      }),
    );
    await screen.findByText('toko-contoh-com');
    expect(screen.getByRole('button', { name: 'Salin tanpa data database' })).toBeTruthy();
    const link = screen.getByRole('link', { name: /Unduh dump/ });
    expect(link.getAttribute('href')).toBe('/api/vms/vm1/aws-copy/dump?database=toko_db');
  });
});

describe('AwsCopyStatus', () => {
  it('kosong bila belum pernah disalin; menampilkan hasil bila ada', () => {
    const { container, rerender } = render(<AwsCopyStatus state={undefined} />);
    expect(container.textContent).toBe('');
    rerender(
      <AwsCopyStatus
        state={{
          kind: 'site',
          id: 's1',
          dbChoice: null,
          lastAt: Date.now(),
          lastOk: true,
          failedStep: null,
          summary: {
            httpStatus: 200,
            ssl: false,
            port: 8001,
            warnings: [],
            fileBytes: 0,
            dbBytes: 0,
          },
        }}
      />,
    );
    expect(screen.getByText(/Terakhir disalin ke AWS/)).toBeTruthy();
    expect(screen.getByText('Sukses')).toBeTruthy();
    expect(screen.getByText(/SSL belum terpasang/)).toBeTruthy();
  });

  it('ditolak karena situs aktif di AWS: tampil sebagai ditunda, bukan gagal', () => {
    render(
      <AwsCopyStatus
        state={{
          kind: 'site',
          id: 's1',
          dbChoice: null,
          lastAt: Date.now(),
          lastOk: false,
          failedStep: 'aktif',
          summary: null,
        }}
      />,
    );
    expect(screen.getByText(/Ditunda: situs sedang aktif di AWS/)).toBeTruthy();
    expect(screen.queryByText('Gagal')).toBeNull();
  });
});
