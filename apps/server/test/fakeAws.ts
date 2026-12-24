import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { generateKeyPair } from '../src/ssh/connect.js';

const { Server } = ssh2;

export interface AwsCall {
  cmd: string;
  job: string | null;
  /** Isi stdin apa adanya (biner), mis. tar.gz atau dump. */
  stdin: Buffer;
  /** Perintah mentah seperti yang diterima (SSH_ORIGINAL_COMMAND). */
  raw: string;
}

export interface FakeAwsOptions {
  /** Nama situs (di AWS) yang sedang melayani pengunjung, seperti ACTIVE=1 pada fake-aws.js di rancangan. */
  activeSites?: () => string[];
  phpVersions?: string[];
  diskFree?: number;
  ssl?: () => boolean;
  httpStatus?: () => number;
  /** Perintah yang dijawab gagal, mis. { 'kirim-db': 'DATA_RUSAK' }. */
  fail?: () => Record<string, string>;
  hostKey?: string;
  /** Bila true, penerima belum terpasang: semua perintah keluar tanpa JSON. */
  silent?: () => boolean;
}

const COMMAND_RE =
  /^(?:status|mulai|(?:kirim-berkas|kirim-env|kirim-db|terapkan|batal) [0-9a-f]{16})$/;
const JOB = '0123456789abcdef';

/**
 * Penerima AWS tiruan sesuai kontrak di docs/RANCANGAN-SALIN-KE-AWS.md. Menolak perintah di luar daftar baku
 * (seperti forced command `restrict,command=...` di sisi AWS), dan mencatat setiap panggilan beserta stdin-nya.
 */
export async function startFakeAws(opts: FakeAwsOptions = {}) {
  const hostKey = opts.hostKey ?? generateKeyPair('fake-aws-host').privateKey;
  const calls: AwsCall[] = [];
  const conns = new Set<{ end: () => void }>();
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    conns.add(client);
    client.on('close', () => conns.delete(client));
    client.on('error', () => {});
    client.on('authentication', (c) => c.accept());
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acc, _rej, info) => {
          const stream = acc();
          const chunks: Buffer[] = [];
          stream.on('data', (d: Buffer) => chunks.push(d));
          stream.on('end', () => {
            const raw = info.command;
            const reply = (obj: unknown, code: number) => {
              stream.write(`${JSON.stringify(obj)}\n`);
              stream.exit(code);
              stream.end();
            };
            if (opts.silent?.()) {
              stream.exit(127);
              stream.end();
              return;
            }
            if (!COMMAND_RE.test(raw))
              return reply({ ok: false, code: 'GAGAL', error: 'perintah tidak diizinkan' }, 1);
            const [cmd, job] = raw.split(' ') as [string, string | undefined];
            const stdin = Buffer.concat(chunks);
            calls.push({ cmd, job: job ?? null, stdin, raw });
            const failCode = opts.fail?.()[cmd];
            if (failCode)
              return reply({ ok: false, code: failCode, error: `simulasi ${failCode}` }, 1);
            switch (cmd) {
              case 'status': {
                const active = opts.activeSites?.() ?? [];
                const sites = [
                  { name: 'lama', domains: ['lama.contoh.com'], active: active.includes('lama') },
                  ...active
                    .filter((n) => n !== 'lama')
                    .map((n) => ({ name: n, domains: [`${n}.contoh.com`], active: true })),
                ];
                return reply(
                  {
                    ok: true,
                    disk_free: opts.diskFree ?? 8e9,
                    php_versions: opts.phpVersions ?? ['8.3', '8.5'],
                    db_engine: 'mariadb 11.8',
                    active_domains: sites.filter((x) => x.active).flatMap((x) => x.domains),
                    sites,
                  },
                  0,
                );
              }
              case 'mulai': {
                // Seperti penerima asli: situs yang sedang aktif ditolak kecuali manifest memuat timpa=true.
                let m: { name?: string; timpa?: unknown } = {};
                try {
                  m = JSON.parse(stdin.toString('utf8')) as typeof m;
                } catch {
                  /* manifest rusak: biarkan penerima menerima apa adanya */
                }
                if (m.name && (opts.activeSites?.() ?? []).includes(m.name) && m.timpa !== true)
                  return reply({ ok: false, code: 'SITUS_AKTIF', error: 'situs sedang aktif' }, 1);
                return reply({ ok: true, job: JOB, warnings: [] }, 0);
              }
              case 'terapkan':
                return reply(
                  {
                    ok: true,
                    http_status: opts.httpStatus?.() ?? 200,
                    ssl: opts.ssl?.() ?? false,
                    port: 8001,
                    warnings: ['contoh peringatan dari AWS'],
                  },
                  0,
                );
              case 'batal':
                return reply({ ok: true }, 0);
              default:
                return reply({ ok: true, bytes: stdin.length }, 0);
            }
          });
        });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    hostKey,
    calls,
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.end();
        server.close(() => r());
      }),
  };
}
export type FakeAws = Awaited<ReturnType<typeof startFakeAws>>;
