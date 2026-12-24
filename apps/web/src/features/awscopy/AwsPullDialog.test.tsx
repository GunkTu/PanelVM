import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import { AwsPullDialog } from './AwsPullDialog';
import { parsePullPaths, pullPathProblem, type PullPlan } from './awsPullApi';

const plan = (over: Partial<PullPlan> = {}): PullPlan => ({
  source: {
    kind: 'site',
    id: 's1',
    title: 'toko.contoh.com',
    domain: 'toko.contoh.com',
    type: 'laravel',
    rootPath: '/var/www/toko.contoh.com',
  },
  awsName: 'toko-contoh-com',
  aws: {
    configured: true,
    approved: true,
    reachable: true,
    siteExists: true,
    siteActive: true,
    frozen: false,
    error: null,
  },
  awsDb: { name: 'toko_db', engine: 'mariadb', version: '10.11.6', bytes: 2048 },
  awsPaths: [{ path: 'storage/app', exists: true, files: 120, bytes: 5_000_000, newestMs: 1 }],
  home: {
    engine: { flavor: 'mariadb', version: '10.11.6', managed: true },
    databases: ['toko_db', 'lain_db'],
    database: 'toko_db',
    tables: [],
  },
  compare: [
    { table: 'orders', aws: 130, home: 100, awsExact: true, homeExact: true },
    { table: 'users', aws: 12, home: 12, awsExact: true, homeExact: true },
  ],
  suggestion: { paths: ['storage/app'], sinceMs: 1_000, sinceAt: 1_300_000, database: 'toko_db' },
  applied: { paths: ['storage/app'], sinceMs: 1_000 },
  warnings: [],
  ...over,
});

function setup(p: PullPlan = plan(), onStarted = vi.fn(), onClose = vi.fn()) {
  const spy = vi.spyOn(apiModule, 'api').mockImplementation(((
    path: string,
    opts?: { body?: unknown },
  ) => {
    if (path.includes('/aws-pull/plan')) return Promise.resolve(p);
    if (path.endsWith('/aws-pull') && opts?.body)
      return Promise.resolve({ id: 'job1', kind: 'aws_pull', title: 't', status: 'running' });
    return Promise.resolve({});
  }) as typeof apiModule.api);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter>
          <AwsPullDialog
            open
            vmId="vm1"
            kind="site"
            id="s1"
            onClose={onClose}
            onStarted={onStarted}
          />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { spy, onStarted, onClose };
}

const submit = () => screen.getByRole('button', { name: 'Tarik dan timpa data di CT' });
const confirmBox = () => screen.getByLabelText(/Ketik toko\.contoh\.com/);
const postCall = (spy: ReturnType<typeof setup>['spy']) =>
  spy.mock.calls.find(([path]) => String(path).endsWith('/aws-pull'));

describe('AwsPullDialog', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('menampilkan selisih jumlah baris dan baru bisa dikirim setelah domain diketik persis', async () => {
    const { spy, onStarted } = setup();
    expect(await screen.findByText('orders')).toBeTruthy();
    expect(screen.getByText('+30')).toBeTruthy();
    expect(screen.queryByText('users')).toBeNull(); // tabel yang sama tidak ditampilkan
    expect(screen.getByText(/120 berkas/)).toBeTruthy();
    expect((submit() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh' } });
    expect((submit() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    expect((submit() as HTMLButtonElement).disabled).toBe(false);
    expect(postCall(spy)).toBeUndefined(); // belum ada yang dikirim sebelum disetujui
    fireEvent.click(submit());
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(postCall(spy)?.[1]).toMatchObject({
      method: 'POST',
      body: {
        kind: 'site',
        id: 's1',
        database: 'toko_db',
        paths: ['storage/app'],
        since: 1_000,
        freeze: true,
        confirm: 'toko.contoh.com',
      },
    });
  });

  it('peringatan merah bila CT punya baris lebih banyak daripada AWS', async () => {
    setup(
      plan({
        compare: [{ table: 'orders', aws: 100, home: 130, awsExact: true, homeExact: true }],
      }),
    );
    expect(await screen.findByText(/lebih banyak/)).toBeTruthy();
    expect(screen.getByText(/akan hilang bila ditimpa/)).toBeTruthy();
  });

  it('situs tidak aktif di AWS: ditolak dengan penjelasan dan tombol tetap mati walau konfirmasi benar', async () => {
    setup(plan({ aws: { ...plan().aws, siteActive: false } }));
    expect(await screen.findByText(/tidak sedang melayani pengunjung di AWS/)).toBeTruthy();
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    expect((submit() as HTMLButtonElement).disabled).toBe(true);
  });

  it('situs belum ada di AWS, AWS tak terjangkau, atau belum diatur: tombol mati dengan pesan yang jelas', async () => {
    for (const [aws, text] of [
      [{ ...plan().aws, siteExists: false }, /belum ada di AWS/],
      [
        { ...plan().aws, reachable: false, error: 'Server AWS tidak bisa dijangkau.' },
        /tidak bisa dijangkau/,
      ],
      [{ ...plan().aws, configured: false, approved: false, reachable: false }, /belum diatur/],
    ] as const) {
      vi.restoreAllMocks();
      document.body.innerHTML = '';
      setup(plan({ aws }));
      expect(await screen.findByText(text)).toBeTruthy();
      fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
      expect((submit() as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('folder terlarang atau salah ditolak di layar dan mematikan tombol', async () => {
    setup();
    await screen.findByText('orders');
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    const folders = screen.getByLabelText(/Folder yang ditarik/);
    for (const bad of ['../etc', '.env', 'vendor', 'storage/logs']) {
      fireEvent.change(folders, { target: { value: bad } });
      expect(screen.getByText(/ditolak/), bad).toBeTruthy();
      expect((submit() as HTMLButtonElement).disabled, bad).toBe(true);
    }
  });

  it('hanya database (folder dikosongkan), tanpa pembekuan: body mengikuti pilihan', async () => {
    const { spy, onStarted } = setup();
    await screen.findByText('orders');
    fireEvent.change(screen.getByLabelText(/Folder yang ditarik/), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText(/Bekukan situs di AWS/));
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    fireEvent.click(submit());
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect((postCall(spy)?.[1] as { body: Record<string, unknown> }).body).toMatchObject({
      database: 'toko_db',
      paths: [],
      freeze: false,
    });
  });

  it('hanya berkas (database tidak dicentang): database dikirim null; tanpa pilihan apa pun tombol mati', async () => {
    const { spy, onStarted } = setup();
    await screen.findByText('orders');
    fireEvent.click(screen.getByLabelText(/Tarik database/));
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    fireEvent.click(submit());
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect((postCall(spy)?.[1] as { body: Record<string, unknown> }).body).toMatchObject({
      database: null,
      paths: ['storage/app'],
    });

    vi.restoreAllMocks();
    document.body.innerHTML = '';
    setup();
    await screen.findByText('orders');
    fireEvent.click(screen.getByLabelText(/Tarik database/));
    fireEvent.change(screen.getByLabelText(/Folder yang ditarik/), { target: { value: '' } });
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    expect((submit() as HTMLButtonElement).disabled).toBe(true);
  });

  it('"semua berkas" (centang sejak dimatikan) mengirim since null', async () => {
    const { spy, onStarted } = setup();
    await screen.findByText('orders');
    fireEvent.click(screen.getByLabelText(/Hanya berkas yang berubah sejak salinan terakhir/));
    fireEvent.change(confirmBox(), { target: { value: 'toko.contoh.com' } });
    fireEvent.click(submit());
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect((postCall(spy)?.[1] as { body: Record<string, unknown> }).body.since).toBeNull();
  });

  it('Batal tidak mengirim apa pun selain pratinjau', async () => {
    const { spy, onClose } = setup();
    await screen.findByText('orders');
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(onClose).toHaveBeenCalled();
    expect(spy.mock.calls.every(([path]) => String(path).includes('/aws-pull/plan'))).toBe(true);
  });
});

describe('aturan folder tarik', () => {
  it('sama dengan aturan server', () => {
    for (const ok of ['storage/app', 'public/uploads', 'a/b/c/d/e'])
      expect(pullPathProblem(ok), ok).toBeNull();
    for (const bad of [
      '../x',
      '/etc',
      '.env',
      '.env.production',
      'a/.git',
      'vendor',
      'a/node_modules/b',
      'storage/logs',
      'storage/framework/cache',
      'bootstrap/cache',
      'a b',
      'a/b/c/d/e/f',
    ])
      expect(pullPathProblem(bad), bad).not.toBeNull();
    expect(parsePullPaths(' storage/app,\npublic/uploads/ , storage/app ,, ')).toEqual([
      'storage/app',
      'public/uploads',
    ]);
  });
});
