import { EventEmitter } from 'node:events';
import type { Client as SshClient } from 'ssh2';
import { describe, expect, it } from 'vitest';
import { runSteps } from '../src/modules/software/install.js';
import { unzipStep, unzipVerdict } from '../src/modules/software/unzip.js';

// Keluaran asli unzip 6.00.
const MISMATCH = `node_modules/x/snow #U2603/:  mismatching "local" filename (node_modules/x/snow /),
         continuing with "central" filename version
`;
const PASSWORD = '   skipping: rahasia.txt             unable to get password\n';

function fakeClient(code: number, stderr: string, commands: string[] = []): SshClient {
  return {
    exec(command: string, cb: (err: undefined, channel: unknown) => void) {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close: () => {},
        end: () =>
          queueMicrotask(() => {
            if (stderr) channel.stderr.emit('data', Buffer.from(stderr));
            channel.emit('close', code);
          }),
      });
      cb(undefined, channel);
    },
  } as unknown as SshClient;
}

const extract = async (code: number, stderr: string) => {
  const commands: string[] = [];
  let log = '';
  const run = runSteps(
    fakeClient(code, stderr, commands),
    {},
    [unzipStep('/tmp/a.zip', '/tmp/s'), { title: 'Lanjutan', argv: ['true'] }],
    (t) => (log += t),
  );
  const error = await run.then(
    () => null,
    (e: Error) => e.message,
  );
  return { error, log, commands };
};

describe('ekstrak zip', () => {
  it('peringatan unzip (kode 1) tidak menggagalkan langkah', async () => {
    const commands: string[] = [];
    let log = '';
    await runSteps(
      fakeClient(1, MISMATCH, commands),
      {},
      [unzipStep('/tmp/a.zip', '/tmp/s')],
      (t) => (log += t),
    );
    expect(commands[0]).toBe("'env' 'LC_ALL=C.UTF-8' 'unzip' '-q' '-o' '/tmp/a.zip' '-d' '/tmp/s'");
    expect(log).toContain('mismatching "local" filename');
    expect(log).toContain('[peringatan] unzip memberi peringatan');
  });

  it('zip berpassword tetap gagal dan langkah berikutnya tidak dijalankan', async () => {
    const r = await extract(5, PASSWORD);
    expect(r.error).toMatch(/berpassword/);
    expect(r.commands).toHaveLength(1);
  });

  it('berkas yang dilewati tidak dianggap sekadar peringatan', () => {
    expect(unzipVerdict(1, `${MISMATCH}${PASSWORD}`)).toHaveProperty('fail');
    expect(unzipVerdict(1, '   skipping: a.bin  need PK compat. v6.3\n')).toHaveProperty('fail');
    expect(unzipVerdict(81, '')).toHaveProperty('fail');
    expect(unzipVerdict(82, '')).toHaveProperty('fail');
  });

  it('kode lain (mis. zip rusak atau disk penuh) tetap gagal biasa', async () => {
    for (const code of [2, 9, 50, 127]) expect(unzipVerdict(code, '')).toBeNull();
    const r = await extract(9, 'End-of-central-directory signature not found.\n');
    expect(r.error).toBe(
      'Langkah "Ekstrak arsip zip" gagal (kode 9). Lihat log di atas untuk penyebabnya.',
    );
  });
});
