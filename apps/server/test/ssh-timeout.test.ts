import net, { type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { generateKeyPair, openSsh } from '../src/ssh/connect.js';

const target = (port: number) => ({
  host: '127.0.0.1',
  port,
  username: 'root',
  privateKey: generateKeyPair('uji').privateKey,
  expectedFingerprint: 'SHA256:belum-penting',
});

describe('pesan SSH timeout', () => {
  it('port menjawab tetapi SSH diam: pesannya berbeda dari port yang mati', async () => {
    // Menerima TCP lalu tidak pernah bicara, seperti paket balasan yang dibuang di tengah jalan.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(openSsh(target(port), undefined, 500)).rejects.toMatchObject({
        code: 'ssh_timeout',
        message: expect.stringContaining('menjawab, tetapi login SSH tidak selesai'),
      });
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 20_000);

  it('port tertutup: dilaporkan menolak koneksi', async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((r) => server.close(() => r()));
    await expect(openSsh(target(port))).rejects.toMatchObject({ code: 'ssh_refused' });
  });
});
