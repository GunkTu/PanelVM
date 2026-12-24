import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components';
import * as apiModule from '../../lib/api';
import * as uploadModule from '../../lib/upload';
import { AutoDeployTab } from './AutoDeployTab';
import type { ProjectView, SessionView, UpdateChoices, UpdatePlanResponse } from './autoDeployApi';

const REF = 'site-0f8fad5b-d9cb-469f-a165-70867728950e';
const ROOT = '/var/www/toko.contoh.com';

const project = (over: Partial<ProjectView> = {}): ProjectView => ({
  ref: REF,
  kind: 'site',
  family: 'laravel',
  label: 'Laravel',
  name: 'toko.contoh.com',
  domain: 'toko.contoh.com',
  path: ROOT,
  envPath: `${ROOT}/.env`,
  phpVersion: '8.2',
  git: { url: 'https://github.com/acme/toko.git', branch: 'main' },
  keep: ['includes/koneksi.php'],
  main: false,
  createdAt: 1_700_000_000_000,
  updatedAt: null,
  ...over,
});

const job = (status: 'running' | 'succeeded' | 'failed' = 'succeeded') => ({
  id: 'j1',
  kind: 'deploy',
  title: 'Perbarui toko.contoh.com',
  status,
  log: 'log proses\n',
  createdAt: 1,
  finishedAt: 2,
});

const updateSession = (over: Partial<SessionView> = {}): SessionView => ({
  id: 's1',
  name: 'toko.contoh.com',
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
  target: {
    ref: REF,
    kind: 'site',
    name: 'toko.contoh.com',
    label: 'Laravel',
    path: ROOT,
    envPath: `${ROOT}/.env`,
  },
  ...over,
});

const updatePlan = (over: Partial<UpdatePlanResponse> = {}): UpdatePlanResponse => ({
  os: 'Debian GNU/Linux 12 (bookworm)',
  plan: {
    deps: [
      {
        id: 'php',
        label: 'PHP 8.2',
        state: 'ok',
        detail: 'Terpasang dengan ekstensi yang dibutuhkan.',
      },
      { id: 'composer', label: 'Composer', state: 'ok', detail: 'Sudah ada.' },
    ],
    blockers: [],
    warnings: [],
    chosen: { phpVersion: '8.2', migrate: true, optimize: true, buildFrontend: true },
    steps: [
      'Menyalakan mode pemeliharaan sebentar (pengunjung melihat halaman "sedang dipelihara").',
      'Menjalankan migrasi database.',
    ],
    setup: [],
  },
  keep: {
    saved: ['includes/koneksi.php'],
    suggested: ['config.php'],
    chosen: ['includes/koneksi.php', 'config.php'],
    protected: ['.env', 'storage/', 'public/storage'],
  },
  envMissing: [],
  ...over,
});

/** Rencana bawaan yang mengikuti pilihan yang dikirim, seperti server sungguhan. */
const planFor = (body: UpdateChoices): UpdatePlanResponse => {
  const p = updatePlan();
  return {
    ...p,
    plan: {
      ...p.plan,
      chosen: {
        ...p.plan.chosen,
        migrate: body.migrate ?? p.plan.chosen.migrate,
        optimize: body.optimize ?? p.plan.chosen.optimize,
        buildFrontend: body.buildFrontend ?? p.plan.chosen.buildFrontend,
      },
    },
    keep: { ...p.keep, chosen: body.keep ?? p.keep.chosen },
  };
};

interface Call {
  path: string;
  body?: unknown;
}

function Where() {
  const l = useLocation();
  return <output data-testid="where">{`${l.pathname}${l.search}`}</output>;
}

function setup(
  opts: {
    projects?: ProjectView[];
    session?: SessionView;
    plan?: UpdatePlanResponse;
    list?: unknown[];
  } = {},
) {
  const calls: Call[] = [];
  const s = opts.session ?? updateSession();
  vi.spyOn(apiModule, 'api').mockImplementation(((path: string, o?: { body?: unknown }) => {
    calls.push({ path, body: o?.body });
    if (path.endsWith('/autodeploy/projects'))
      return Promise.resolve({ items: opts.projects ?? [project()] });
    if (/\/autodeploy\/projects\/[^/]+\/git$/.test(path))
      return Promise.resolve({
        session: updateSession({ status: 'staging' }),
        job: job('running'),
      });
    if (path.endsWith('/update-plan'))
      return Promise.resolve(opts.plan ?? planFor((o?.body ?? {}) as UpdateChoices));
    if (path.endsWith('/update-start'))
      return Promise.resolve({
        session: updateSession({ status: 'deploying', deployJobId: 'j2' }),
        job: job('running'),
      });
    if (path.endsWith('/discard')) return Promise.resolve({ ok: true });
    if (path.endsWith('/autodeploy') && !o?.body)
      return Promise.resolve({ items: opts.list ?? [] });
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
          <Where />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

const planCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/update-plan'));
const lastPlanBody = (calls: Call[]) => planCalls(calls).at(-1)?.body as { keep?: string[] };

/** Dari daftar proyek ke tinjauan lewat sumber Git yang tersimpan. */
async function toReview() {
  fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Analisis versi baru' }));
  // Judul kartu muncul lebih dulu; rencana siap saat daftar berkas yang dilindungi tampil.
  await screen.findByRole('list', { name: 'Dilindungi otomatis' }, { timeout: 4000 });
}

describe('Perbarui proyek yang sudah di-deploy', () => {
  beforeAll(() => {
    // jsdom tidak mengimplementasikan Element.scrollTo (dipakai JobLog untuk menggulir log ke bawah).
    Object.defineProperty(Element.prototype, 'scrollTo', {
      value: () => undefined,
      configurable: true,
      writable: true,
    });
  });
  beforeEach(() => vi.restoreAllMocks());
  afterEach(cleanup);

  it('daftar proyek: nama, jenis, sumber Git, jumlah berkas dilindungi, dan tombol Perbarui', async () => {
    setup({ projects: [project({ main: true })] });
    expect(await screen.findByText('Proyek di VM ini')).toBeTruthy();
    expect(screen.getByText('toko.contoh.com')).toBeTruthy();
    expect(screen.getByText('Laravel')).toBeTruthy();
    expect(screen.getByText('PHP 8.2')).toBeTruthy();
    expect(screen.getByText('Situs utama')).toBeTruthy();
    expect(screen.getByText(/Git: github\.com\/acme\/toko \(main\)/)).toBeTruthy();
    expect(screen.getByText(/1 berkas dilindungi/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Perbarui toko.contoh.com' })).toBeTruthy();
  });

  it('VM tanpa proyek: daftar tidak muncul dan formulir deploy baru tetap tersedia', async () => {
    setup({ projects: [] });
    expect(await screen.findByLabelText('Nama proyek')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Proyek di VM ini')).toBeNull());
    expect(screen.queryByRole('button', { name: /^Perbarui / })).toBeNull();
  });

  it('menu aksi: jalan pintas Git, File Manager, dan Edit .env hanya bila tersedia', async () => {
    setup({ projects: [project({ git: null, envPath: null, family: 'php', label: 'PHP' })] });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Aksi lainnya untuk toko.contoh.com' }),
    );
    expect(
      await screen.findByRole('menuitem', { name: 'Buka folder di File Manager' }),
    ).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Perbarui dari Git/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Edit .env' })).toBeNull();
  });

  it('menu aksi: Buka folder dan Edit .env menuju File Manager dengan jalur yang benar', async () => {
    setup();
    const trigger = await screen.findByRole('button', {
      name: 'Aksi lainnya untuk toko.contoh.com',
    });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit .env' }));
    await waitFor(() =>
      expect(screen.getByTestId('where').textContent).toBe(
        `/vms/vm1/files?path=${encodeURIComponent(ROOT)}&edit=${encodeURIComponent(`${ROOT}/.env`)}`,
      ),
    );
  });

  it('jalan pintas "Perbarui dari Git" memakai Git tersimpan tanpa mengirim URL', async () => {
    const calls = setup();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Aksi lainnya untuk toko.contoh.com' }),
    );
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Perbarui dari Git (main)' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === `/api/vms/vm1/autodeploy/projects/${REF}/git`)).toBe(
        true,
      ),
    );
    expect(calls.find((c) => c.path.endsWith('/git'))?.body).toEqual({});
    // sesi dibuka dan tinjauan pembaruan muncul
    expect(await screen.findByText('Pengaturan pembaruan', {}, { timeout: 4000 })).toBeTruthy();
  });

  it('formulir pembaruan: sumber Git terisi dari proyek; analisis mengirim url dan branch', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
    expect(await screen.findByRole('heading', { name: 'Perbarui toko.contoh.com' })).toBeTruthy();
    expect((screen.getByLabelText(/URL repositori/) as HTMLInputElement).value).toBe(
      'https://github.com/acme/toko.git',
    );
    expect((screen.getByLabelText('Branch') as HTMLInputElement).value).toBe('main');
    // jaminan data aman ditampilkan sebelum apa pun dikirim
    expect(screen.getByText(/tidak ditimpa/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'rilis/2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analisis versi baru' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith(`/projects/${REF}/git`))).toBe(true),
    );
    expect(calls.find((c) => c.path.endsWith(`/projects/${REF}/git`))?.body).toEqual({
      url: 'https://github.com/acme/toko.git',
      branch: 'rilis/2',
    });
    expect(await screen.findByText('Pengaturan pembaruan', {}, { timeout: 4000 })).toBeTruthy();
  });

  it('formulir pembaruan: arsip diunggah ke endpoint proyek (tanpa nama baru)', async () => {
    const up = vi.spyOn(uploadModule, 'uploadRaw').mockResolvedValue({
      session: updateSession({ status: 'staging' }),
      job: job('running'),
    });
    setup({ projects: [project({ git: null })] });
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
    const file = new File(['PK'], 'toko-v2.zip', { type: 'application/zip' });
    fireEvent.change(await screen.findByLabelText('Arsip source code'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Analisis versi baru' }));
    await waitFor(() => expect(up).toHaveBeenCalled());
    const [method, url, sent] = up.mock.calls[0]!;
    expect(method).toBe('POST');
    expect(url).toBe(`/api/vms/vm1/autodeploy/projects/${REF}/upload?filename=toko-v2.zip`);
    expect(sent).toBe(file);
  });

  it('formulir pembaruan menolak arsip berformat salah dan URL tidak valid sebelum mengirim', async () => {
    const up = vi.spyOn(uploadModule, 'uploadRaw');
    const calls = setup({ projects: [project({ git: null })] });
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analisis versi baru' }));
    expect(await screen.findByText('Pilih arsip source code terlebih dulu.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Arsip source code'), {
      target: { files: [new File(['x'], 'toko.exe')] },
    });
    expect(await screen.findByText(/Format didukung/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Analisis versi baru' }));
    expect(up).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Dari Git/ }));
    fireEvent.change(screen.getByLabelText(/URL repositori/), {
      target: { value: 'http://x.com/a' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Analisis versi baru' }));
    expect(await screen.findByText(/URL harus https/)).toBeTruthy();
    expect(calls.some((c) => c.path.includes('/projects/') && c.path.endsWith('/git'))).toBe(false);
  });

  it('tinjauan: berkas dilindungi otomatis, tersimpan, dan disarankan terlihat; tanpa deploy baru', async () => {
    setup();
    await toReview();
    const protectedList = screen.getByRole('list', { name: 'Dilindungi otomatis' });
    expect(within(protectedList).getByText('.env')).toBeTruthy();
    expect(within(protectedList).getByText('storage/')).toBeTruthy();
    const saved = screen.getByRole('checkbox', {
      name: /includes\/koneksi\.php/,
    }) as HTMLInputElement;
    const suggested = screen.getByRole('checkbox', { name: /config\.php/ }) as HTMLInputElement;
    expect(saved.checked).toBe(true);
    expect(suggested.checked).toBe(true);
    expect(screen.getByText('tersimpan dari pembaruan sebelumnya')).toBeTruthy();
    expect(screen.getByText(/disarankan: ada di proyek Anda dan di versi baru/)).toBeTruthy();
    expect(screen.getByText('Menjalankan migrasi database.')).toBeTruthy();
    // bukan tinjauan deploy baru
    expect(screen.queryByRole('button', { name: 'Deploy sekarang' })).toBeNull();
    expect(screen.queryByLabelText('Domain')).toBeNull();
  });

  it('tinjauan: mencentang ulang menghitung ulang rencana dengan daftar yang dipilih', async () => {
    const calls = setup();
    await toReview();
    // sebelum diubah, server memakai daftar bawaannya sendiri (keep tidak dikirim)
    expect(planCalls(calls)[0]?.body).toEqual({});
    fireEvent.click(screen.getByRole('checkbox', { name: /config\.php/ }));
    await waitFor(() => expect(lastPlanBody(calls).keep).toEqual(['includes/koneksi.php']));
    fireEvent.click(screen.getByRole('checkbox', { name: /includes\/koneksi\.php/ }));
    await waitFor(() => expect(lastPlanBody(calls).keep).toEqual([]));
  });

  it('tinjauan: jalur tambahan dinormalkan, ditolak bila tidak valid, dan tidak digandakan', async () => {
    const calls = setup();
    await toReview();
    const input = screen.getByLabelText('Lindungi berkas atau folder lain');
    const add = screen.getByRole('button', { name: 'Tambah' });

    for (const bad of ['../etc/passwd', '/etc/passwd', 'a b.php', 'data/*.db', '.git']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.click(add);
      expect(await screen.findByText(/Jalur tidak valid/), bad).toBeTruthy();
    }
    // tidak ada yang terkirim ke server dari jalur yang ditolak
    expect(planCalls(calls).every((c) => (c.body as { keep?: string[] }).keep === undefined)).toBe(
      true,
    );

    fireEvent.change(input, { target: { value: './uploads/' } });
    fireEvent.click(add);
    await waitFor(() =>
      expect(lastPlanBody(calls).keep).toEqual(['includes/koneksi.php', 'config.php', 'uploads']),
    );
    expect((screen.getByRole('checkbox', { name: /uploads/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByText('ditambahkan oleh Anda')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('');

    // menambah jalur yang sama tidak menggandakan
    fireEvent.change(input, { target: { value: 'uploads' } });
    fireEvent.click(add);
    expect(screen.getAllByRole('checkbox', { name: /uploads/ })).toHaveLength(1);
  });

  it('tinjauan: Perbarui sekarang mengirim persis pilihan yang ditinjau', async () => {
    const calls = setup();
    await toReview();
    fireEvent.click(screen.getByRole('checkbox', { name: /config\.php/ })); // tidak dilindungi
    fireEvent.click(screen.getByRole('checkbox', { name: /Cache ulang konfigurasi/ })); // matikan cache
    const go = screen.getByRole('button', { name: 'Perbarui sekarang' }) as HTMLButtonElement;
    await waitFor(() => expect(go.disabled).toBe(false), { timeout: 4000 });
    fireEvent.click(go);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/update-start'))).toBe(true));
    const body = calls.find((c) => c.path.endsWith('/update-start'))!.body as Record<
      string,
      unknown
    >;
    expect(body).toEqual({
      migrate: true,
      optimize: false,
      buildFrontend: true,
      keep: ['includes/koneksi.php'],
    });
  });

  it('tinjauan: hal yang menghalangi ditampilkan dan tombol Perbarui tetap mati', async () => {
    const base = updatePlan();
    setup({
      plan: {
        ...base,
        plan: {
          ...base.plan,
          blockers: [
            'Source ini terdeteksi sebagai Node.js, tetapi toko.contoh.com adalah proyek Laravel.',
          ],
        },
      },
    });
    await toReview();
    expect(await screen.findByText('Belum bisa diperbarui')).toBeTruthy();
    expect(screen.getByText(/terdeteksi sebagai Node\.js/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Perbarui sekarang' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('tinjauan: variabel .env baru ditampilkan sebagai nama saja dengan tautan edit di tab baru', async () => {
    setup({ plan: updatePlan({ envMissing: ['STRIPE_KEY', 'MAIL_FROM'] }) });
    await toReview();
    expect(await screen.findByText('Versi baru memakai variabel .env yang belum ada')).toBeTruthy();
    expect(screen.getByText('STRIPE_KEY, MAIL_FROM')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Edit .env di tab baru' });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('href')).toBe(
      `/vms/vm1/files?path=${encodeURIComponent(ROOT)}&edit=${encodeURIComponent(`${ROOT}/.env`)}`,
    );
  });

  it('tinjauan: percobaan pembaruan yang gagal tampil dengan pesan dan log, dan bisa diulang', async () => {
    setup({
      session: updateSession({
        error: 'Langkah "Migrasi database" gagal (kode 1). Lihat log di atas untuk penyebabnya.',
        deployJobId: 'j2',
      }),
    });
    await toReview();
    expect(await screen.findByText('Percobaan pembaruan sebelumnya gagal')).toBeTruthy();
    expect(screen.getByText(/Sebagian berkas mungkin sudah diganti/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lihat log percobaan tadi' })).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Perbarui sekarang' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it('sesi pembaruan yang gagal saat menyiapkan source: jelas bahwa proyek belum berubah', async () => {
    setup({
      session: updateSession({
        status: 'failed',
        error: 'Repositori tidak bisa diambil. Periksa URL dan branch-nya.',
      }),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analisis versi baru' }));
    expect(await screen.findByText(/belum diubah sama sekali/, {}, { timeout: 4000 })).toBeTruthy();
    expect(
      screen.getByText('Repositori tidak bisa diambil. Periksa URL dan branch-nya.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Kembali ke daftar proyek' })).toBeTruthy();
  });

  it('pembaruan selesai: tautan buka situs, File Manager, dan Edit .env', async () => {
    setup({
      session: updateSession({
        status: 'done',
        result: {
          kind: 'site',
          id: 'x',
          name: 'toko.contoh.com',
          domain: 'toko.contoh.com',
          port: null,
          main: false,
        },
      }),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui toko.contoh.com' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analisis versi baru' }));
    expect(await screen.findByText('Pembaruan selesai', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Buka situs' }).getAttribute('href')).toBe(
      'http://toko.contoh.com',
    );
    fireEvent.click(screen.getByRole('link', { name: 'Edit .env' }));
    await waitFor(() =>
      expect(screen.getByTestId('where').textContent).toContain(
        `edit=${encodeURIComponent(`${ROOT}/.env`)}`,
      ),
    );
  });

  it('sesi pembaruan yang belum selesai ditandai dan bisa dilanjutkan atau dihapus', async () => {
    const calls = setup({
      list: [
        {
          id: 's1',
          name: 'toko.contoh.com',
          status: 'ready',
          label: 'Laravel 11',
          update: true,
          touched: 1,
        },
      ],
    });
    expect(await screen.findByText('Sesi yang belum selesai')).toBeTruthy();
    expect(screen.getByText('Pembaruan')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/s1/discard'))).toBe(true));
  });

  it('proyek Node.js: tidak menampilkan opsi Laravel dan tetap menawarkan berkas dilindungi', async () => {
    const node = updateSession({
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
        env: [],
      },
      target: {
        ref: 'app-0f8fad5b-d9cb-469f-a165-70867728950e',
        kind: 'app',
        name: 'api-toko',
        label: 'Node.js',
        path: '/srv/api-toko',
        envPath: '/srv/api-toko/.env',
      },
    });
    const base = updatePlan();
    setup({
      projects: [
        project({
          ref: 'app-0f8fad5b-d9cb-469f-a165-70867728950e',
          kind: 'app',
          family: 'node',
          label: 'Node.js',
          name: 'api-toko',
          phpVersion: null,
          domain: null,
        }),
      ],
      session: node,
      plan: {
        ...base,
        plan: { ...base.plan, chosen: { ...base.plan.chosen, migrate: false, optimize: false } },
        keep: { ...base.keep, protected: ['.env'] },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Perbarui api-toko' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analisis versi baru' }));
    await screen.findByRole('list', { name: 'Dilindungi otomatis' }, { timeout: 4000 });
    expect(screen.queryByRole('checkbox', { name: /Jalankan migrasi database/ })).toBeNull();
    expect(screen.getByRole('list', { name: 'Dilindungi otomatis' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Perbarui sekarang' })).toBeTruthy();
  });
});
