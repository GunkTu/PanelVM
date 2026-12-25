import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import { AutoDeployTab } from './AutoDeployTab';
import type { PlanResponse, SessionView } from './autoDeployApi';

const job = (status: 'running' | 'succeeded' | 'failed' = 'succeeded') => ({
  id: 'j1',
  kind: 'deploy',
  title: 'Analisis toko',
  status,
  log: 'log proses\n',
  createdAt: 1,
  finishedAt: 2,
});

const session = (over: Partial<SessionView> = {}): SessionView => ({
  id: 's1',
  name: 'toko',
  source: { kind: 'git', url: 'https://github.com/acme/toko.git', branch: 'main' },
  status: 'ready',
  error: null,
  jobId: 'j1',
  deployJobId: null,
  analysis: {
    family: 'php',
    framework: 'laravel',
    label: 'Laravel 11 (PHP 8.2+)',
    hints: ['composer.json meminta laravel/framework ^11.0'],
    warnings: [],
    problems: [],
    php: { siteKind: 'laravel', db: 'mysql', frontendBuild: true, redis: false },
    node: null,
    python: null,
    env: [],
  },
  result: null,
  created: false,
  ...over,
});

const plan = (over: Partial<PlanResponse['plan']> = {}): PlanResponse => ({
  os: 'Debian GNU/Linux 12 (bookworm)',
  suggestedDomain: 'toko.local',
  plan: {
    deps: [
      {
        id: 'nginx',
        label: 'Nginx',
        state: 'install',
        detail: 'Web server belum ada; akan dipasang.',
      },
      {
        id: 'php',
        label: 'PHP 8.2',
        state: 'ok',
        detail: 'Terpasang dengan ekstensi yang dibutuhkan.',
      },
    ],
    installs: [{ item: 'nginx' }],
    blockers: [],
    warnings: ['Aplikasi memakai Redis.'],
    chosen: {
      phpVersion: '8.2',
      webServer: 'nginx',
      migrate: true,
      optimize: true,
      createDb: true,
      buildFrontend: true,
    },
    phpChoices: [
      { version: '8.2', installed: true },
      { version: '8.3', installed: false },
    ],
    needWebServerChoice: false,
    domain: 'required',
    steps: ['Memasang: Nginx.', 'Menyiapkan situs dan konfigurasi web server.'],
    ...over,
  },
});

interface Calls {
  path: string;
  body?: unknown;
}

function setup(opts: { session?: SessionView; plan?: PlanResponse; list?: unknown[] } = {}) {
  const calls: Calls[] = [];
  const s = opts.session ?? session();
  vi.spyOn(apiModule, 'api').mockImplementation(((path: string, o?: { body?: unknown }) => {
    calls.push({ path, body: o?.body });
    if (path.endsWith('/autodeploy') && !o?.body)
      return Promise.resolve({ items: opts.list ?? [] });
    if (path.endsWith('/autodeploy/git'))
      return Promise.resolve({ session: session({ status: 'staging' }), job: job('running') });
    if (path.endsWith('/plan')) return Promise.resolve(opts.plan ?? plan());
    if (path.endsWith('/start'))
      return Promise.resolve({
        session: session({ status: 'deploying', deployJobId: 'j2' }),
        job: job('running'),
      });
    if (path.endsWith('/discard')) return Promise.resolve({ ok: true });
    if (path.includes('/autodeploy/s1')) return Promise.resolve({ session: s });
    if (path.includes('/jobs/')) return Promise.resolve(job());
    return Promise.resolve({});
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter>
          <AutoDeployTab vmId="vm1" />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

const toReview = async (label = 'Laravel 11 (PHP 8.2+)') => {
  fireEvent.change(await screen.findByLabelText('Nama proyek'), { target: { value: 'toko' } });
  fireEvent.click(screen.getByRole('button', { name: /Dari Git/ }));
  fireEvent.change(screen.getByLabelText(/URL repositori/), {
    target: { value: 'https://github.com/acme/toko.git' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Analisis source' }));
  await screen.findByText(label, {}, { timeout: 4000 });
};

describe('Deploy Otomatis', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(cleanup);

  it('formulir menolak nama dan URL yang tidak valid sebelum mengirim apa pun', async () => {
    const calls = setup();
    fireEvent.change(await screen.findByLabelText('Nama proyek'), {
      target: { value: 'Toko Saya' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Dari Git/ }));
    fireEvent.change(screen.getByLabelText(/URL repositori/), {
      target: { value: 'http://x.com/a' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Analisis source' }));
    expect(await screen.findByText(/Nama 2-31 karakter/)).toBeTruthy();
    expect(screen.getByText(/URL harus https/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/autodeploy/git'))).toBe(false);
  });

  it('alur Git: analisis, tinjauan rencana, isi domain, lalu Deploy mengirim pilihan yang ditinjau', async () => {
    const calls = setup();
    await toReview();
    expect(calls.find((c) => c.path.endsWith('/autodeploy/git'))?.body).toEqual({
      name: 'toko',
      url: 'https://github.com/acme/toko.git',
      branch: 'main',
    });

    // dependensi dan langkah dari rencana server
    expect(await screen.findByText('Akan dipasang', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('Sudah ada')).toBeTruthy();
    expect(screen.getByText('Menyiapkan situs dan konfigurasi web server.')).toBeTruthy();
    expect(screen.getByText('Aplikasi memakai Redis.')).toBeTruthy();

    // domain wajib: tombol Deploy menunggu domain dan rencana yang sudah dihitung ulang
    const domain = screen.getByLabelText('Domain');
    fireEvent.change(domain, { target: { value: 'toko.contoh.com' } });
    const deploy = screen.getByRole('button', { name: 'Deploy sekarang' });
    await waitFor(
      () =>
        expect(
          calls.some(
            (c) =>
              c.path.endsWith('/plan') &&
              (c.body as { domain: string | null }).domain === 'toko.contoh.com',
          ),
        ).toBe(true),
      { timeout: 4000 },
    );
    await waitFor(() => expect((deploy as HTMLButtonElement).disabled).toBe(false), {
      timeout: 4000,
    });
    fireEvent.click(deploy);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/start'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/start'))?.body).toMatchObject({
      domain: 'toko.contoh.com',
      phpVersion: '8.2',
      webServer: 'nginx',
      migrate: true,
      optimize: true,
      createDb: true,
      buildFrontend: true,
      env: [],
    });
  });

  const toDeploy = async (calls: Calls[]) => {
    fireEvent.change(await screen.findByLabelText('Domain'), {
      target: { value: 'toko.contoh.com' },
    });
    await waitFor(
      () =>
        expect(
          calls.some(
            (c) =>
              c.path.endsWith('/plan') &&
              (c.body as { domain: string | null }).domain === 'toko.contoh.com',
          ),
        ).toBe(true),
      { timeout: 4000 },
    );
    const deploy = screen.getByRole('button', { name: 'Deploy sekarang' }) as HTMLButtonElement;
    await waitFor(() => expect(deploy.disabled).toBe(false), { timeout: 4000 });
    fireEvent.click(deploy);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/start'))).toBe(true));
    return calls.find((c) => c.path.endsWith('/start'))!.body as Record<string, unknown>;
  };

  it('situs utama: tercentang bawaan dan ikut terkirim; bisa dimatikan sebelum Deploy', async () => {
    const offered = { offered: true, chosen: true, note: null };
    const calls = setup({ plan: plan({ defaultSite: offered }) });
    await toReview();
    const box = (await screen.findByRole(
      'checkbox',
      { name: /Jadikan situs utama/ },
      { timeout: 4000 },
    )) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect((await toDeploy(calls))['makeDefault']).toBe(true);

    cleanup();
    vi.restoreAllMocks();
    const calls2 = setup({ plan: plan({ defaultSite: offered }) });
    await toReview();
    const box2 = (await screen.findByRole(
      'checkbox',
      { name: /Jadikan situs utama/ },
      { timeout: 4000 },
    )) as HTMLInputElement;
    fireEvent.click(box2);
    await waitFor(() => expect(box2.checked).toBe(false));
    await waitFor(
      () =>
        expect(
          calls2.some(
            (c) =>
              c.path.endsWith('/plan') &&
              (c.body as { makeDefault?: boolean }).makeDefault === false,
          ),
        ).toBe(true),
      { timeout: 4000 },
    );
    expect((await toDeploy(calls2))['makeDefault']).toBe(false);
  });

  it('data awal: ditawarkan bila ada seeder, tercentang, dan ikut terkirim saat Deploy', async () => {
    const base = plan().plan;
    const calls = setup({
      plan: plan({
        chosen: { ...base.chosen, seed: true },
        seed: { offered: true, note: null },
      }),
    });
    await toReview();
    const box = (await screen.findByRole(
      'checkbox',
      { name: /Isi data awal/ },
      { timeout: 4000 },
    )) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect((await toDeploy(calls))['seed']).toBe(true);
  });

  it('data awal: tanpa seeder tidak ada pilihannya', async () => {
    setup({ plan: plan({ seed: { offered: false, note: null } }) });
    await toReview();
    await screen.findByRole('checkbox', { name: /Jalankan migrasi/ }, { timeout: 4000 });
    expect(screen.queryByRole('checkbox', { name: /Isi data awal/ })).toBeNull();
  });

  it('sudah ada situs utama lain: hanya catatan, tanpa pilihan, dan Deploy tidak mengirim makeDefault', async () => {
    const note =
      'Situs utama VM ini sudah ada (lama.contoh.com) dan tidak diganti oleh deploy ini.';
    const calls = setup({
      plan: plan({ defaultSite: { offered: false, chosen: false, note } }),
    });
    await toReview();
    expect(await screen.findByText(note, {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Jadikan situs utama/ })).toBeNull();
    expect('makeDefault' in (await toDeploy(calls))).toBe(false);
  });

  it('hal yang menghalangi ditampilkan dan tombol Deploy tetap mati', async () => {
    setup({
      plan: plan({ blockers: ['PHP yang dibutuhkan tidak tersedia di repositori VM ini.'] }),
    });
    await toReview();
    expect(
      await screen.findByText(
        'PHP yang dibutuhkan tidak tersedia di repositori VM ini.',
        {},
        { timeout: 4000 },
      ),
    ).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Deploy sekarang' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('aplikasi Node: variabel lingkungan dari .env.example bisa diubah; rahasia disamarkan; baris tidak valid memblokir', async () => {
    const node = session({
      analysis: {
        family: 'node-server',
        framework: 'express',
        label: 'Node.js (Express)',
        hints: [],
        warnings: [],
        problems: [],
        php: null,
        node: { hasBuild: false, start: 'npm run start', outDir: null },
        python: null,
        env: [
          { key: 'API_KEY', value: '' },
          { key: 'GREETING', value: 'halo' },
        ],
      },
    });
    const calls = setup({
      session: node,
      plan: plan({ domain: 'optional', phpChoices: [], deps: [] }),
    });
    await toReview('Node.js (Express)');
    const secret = await screen.findByLabelText('Nilai variabel 1');
    expect((secret as HTMLInputElement).type).toBe('password');
    expect((screen.getByLabelText('Nilai variabel 2') as HTMLInputElement).type).toBe('text');
    fireEvent.change(secret, { target: { value: 'rahasia' } });
    const deploy = await screen.findByRole('button', { name: 'Deploy sekarang' });
    await waitFor(() => expect((deploy as HTMLButtonElement).disabled).toBe(false), {
      timeout: 4000,
    });
    // nama variabel tidak valid memblokir
    fireEvent.change(screen.getByLabelText('Nama variabel 2'), { target: { value: 'A B' } });
    expect(
      (await screen.findAllByRole('alert')).some((a) => /tidak valid/.test(a.textContent ?? '')),
    ).toBe(true);
    expect((deploy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Nama variabel 2'), { target: { value: 'GREETING' } });
    await waitFor(() => expect((deploy as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(deploy);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/start'))).toBe(true));
    expect((calls.find((c) => c.path.endsWith('/start'))?.body as { env: unknown }).env).toEqual([
      { key: 'API_KEY', value: 'rahasia' },
      { key: 'GREETING', value: 'halo' },
    ]);
  });

  it('sesi yang belum selesai bisa dilanjutkan atau dihapus', async () => {
    const calls = setup({
      list: [{ id: 's1', name: 'toko', status: 'ready', label: 'Laravel 11', touched: 1 }],
    });
    expect(await screen.findByText('Sesi yang belum selesai')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/s1/discard'))).toBe(true));
  });

  it('gagal sebelum ada yang terdaftar: tinjauan kembali dengan pesan dan bisa melihat log tadi', async () => {
    setup({
      session: session({
        error: 'Langkah "Pasang Nginx" gagal (kode 100). Lihat log di atas untuk penyebabnya.',
        deployJobId: 'j2',
      }),
    });
    await toReview();
    expect(await screen.findByText('Percobaan deploy sebelumnya gagal')).toBeTruthy();
    expect(screen.getByText(/Belum ada yang terdaftar di panel/)).toBeTruthy();
  });
});
