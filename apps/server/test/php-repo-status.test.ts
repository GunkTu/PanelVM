import { describe, expect, it, vi } from 'vitest';
import { collectStatus } from '../src/modules/software/status.js';
import { execRemote } from '../src/ssh/exec.js';

vi.mock('../src/ssh/exec.js', () => ({ execRemote: vi.fn() }));

/** `sources` = keluaran pemeriksa sumber paket di VM; `versions` = versi PHP yang dikenal apt. */
const php = async (sources: string, versions: string[]) => {
  vi.mocked(execRemote).mockImplementation(async (_ssh, argv) => {
    const out = (stdout: string) => ({ code: 0, stdout, stderr: '', truncated: false });
    if (argv[0] === 'sh' && argv[2]?.includes('sury')) return out(sources);
    if (argv[0] === 'apt-cache' && argv[1] === 'search' && argv[3]?.includes('php'))
      return out(versions.map((v) => `php${v}-fpm - server-side scripting\n`).join(''));
    return out('');
  });
  return (await collectStatus({} as never, { sudo: false })).php;
};

describe('status repositori PHP tambahan', () => {
  it('tanpa sumber tambahan: belum aktif, tidak perlu diperbaiki', async () => {
    expect(await php('', ['8.5'])).toMatchObject({ repoInstalled: false, repoNeedsFix: false });
  });

  it('PPA lama yang kosong (Ubuntu 26.04): perlu diperbaiki, bukan dianggap aktif', async () => {
    expect(await php('ppa\n', ['8.5'])).toMatchObject({
      repoInstalled: false,
      repoNeedsFix: true,
    });
  });

  it('PPA lama yang masih berisi paket tetap disarankan diganti', async () => {
    expect(await php('ppa\n', ['8.4', '8.3'])).toMatchObject({
      repoInstalled: false,
      repoNeedsFix: true,
    });
  });

  it('sumber baru tetapi versi tidak bertambah: perlu diperbaiki', async () => {
    expect(await php('sury\n', ['8.5'])).toMatchObject({
      repoInstalled: false,
      repoNeedsFix: true,
    });
  });

  it('sumber baru yang bekerja: aktif, versi urut dari yang terbaru', async () => {
    const s = await php('sury\n', ['7.4', '8.5', '8.2']);
    expect(s).toMatchObject({ repoInstalled: true, repoNeedsFix: false });
    expect(s.versions.map((v) => v.version)).toEqual(['8.5', '8.2', '7.4']);
  });
});
