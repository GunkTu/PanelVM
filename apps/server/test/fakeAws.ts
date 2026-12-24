import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import ssh2 from 'ssh2';
import { pullPathProblem } from '../src/modules/awscopy/pullguard.js';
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
  /** Perilaku perintah tarik (arah AWS ke rumah). */
  pull?: FakePull;
}

export interface FakePull {
  /** Isi dump (SQL teks); dikirim sebagai gzip. */
  dumpSql?: () => string;
  tarBytes?: () => Buffer;
  /** Kegagalan yang disimulasikan pada aliran biner. */
  fault?: () => '' | 'sha' | 'bytes' | 'notrailer' | 'dump-fail' | 'tar-fail';
  /** Jumlah baris per tabel di AWS. */
  rows?: () => Record<string, number>;
  /** Situs di AWS tidak punya database (data hanya di berkas PHP). */
  noDb?: () => boolean;
}

export const DEFAULT_PULL_SQL =
  '-- dump AWS\nDROP TABLE IF EXISTS `orders`;\nCREATE TABLE `orders` (id int);\nINSERT INTO `orders` VALUES (1),(2),(3);\n';

const COMMAND_RE =
  /^(?:status|mulai|tarik-info|tarik-mulai|(?:kirim-berkas|kirim-env|kirim-db|terapkan|batal|tarik-db|tarik-berkas|tarik-selesai|tarik-batal) [0-9a-f]{16})$/;
const JOB = '0123456789abcdef';

/**
 * Penerima AWS tiruan sesuai kontrak di docs/RANCANGAN-SALIN-KE-AWS.md. Menolak perintah di luar daftar baku
 * (seperti forced command `restrict,command=...` di sisi AWS), dan mencatat setiap panggilan beserta stdin-nya.
 */
export async function startFakeAws(opts: FakeAwsOptions = {}) {
  const hostKey = opts.hostKey ?? generateKeyPair('fake-aws-host').privateKey;
  const calls: AwsCall[] = [];
  const conns = new Set<{ end: () => void }>();
  const frozen = new Set<string>();
  const manifests: Record<string, unknown>[] = [];
  /**
   * Perintah biner (tarik-db/tarik-berkas): jawab SEGERA tanpa menunggu stdin selesai, seperti proses di sshd asli
   * (stderr tetap terbuka walau klien sudah menutup stdin). stdout = data murni, stderr = trailer JSON.
   */
  const streamPull = (
    stream: import('ssh2').ServerChannel,
    cmd: 'tarik-db' | 'tarik-berkas',
    raw: string,
  ) => {
    calls.push({ cmd, job: raw.split(' ')[1] ?? null, stdin: Buffer.alloc(0), raw });
    const fault = opts.pull?.fault?.() ?? '';
    const data =
      cmd === 'tarik-db'
        ? gzipSync(Buffer.from(opts.pull?.dumpSql?.() ?? DEFAULT_PULL_SQL, 'utf8'))
        : (opts.pull?.tarBytes?.() ?? gzipSync(Buffer.from('TARDATA', 'utf8')));
    const failCode = opts.fail?.()[cmd];
    if (failCode || fault === (cmd === 'tarik-db' ? 'dump-fail' : 'tar-fail')) {
      stream.write(data.subarray(0, Math.max(1, data.length >> 1)));
      stream.stderr.write(
        `${JSON.stringify({ ok: false, code: failCode ?? (cmd === 'tarik-db' ? 'DUMP_GAGAL' : 'TAR_GAGAL'), error: 'simulasi' })}\n`,
      );
      stream.exit(1);
      stream.end();
      return;
    }
    stream.write(data);
    if (fault !== 'notrailer') {
      const sha =
        fault === 'sha' ? '0'.repeat(64) : createHash('sha256').update(data).digest('hex');
      const bytes = fault === 'bytes' ? data.length + 1 : data.length;
      stream.stderr.write(`${JSON.stringify({ ok: true, bytes, sha256: sha })}\n`);
    }
    stream.exit(0);
    stream.end();
  };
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
          const bin = /^(tarik-db|tarik-berkas) [0-9a-f]{16}$/.exec(info.command);
          if (bin && !opts.silent?.()) {
            streamPull(stream, bin[1] as 'tarik-db' | 'tarik-berkas', info.command);
            return;
          }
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
                  {
                    name: 'lama',
                    domains: ['lama.contoh.com'],
                    active: active.includes('lama'),
                    frozen: frozen.has('lama'),
                  },
                  ...active
                    .filter((n) => n !== 'lama')
                    .map((n) => ({
                      name: n,
                      domains: [`${n}.contoh.com`],
                      active: true,
                      frozen: frozen.has(n),
                    })),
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
              case 'tarik-info':
              case 'tarik-mulai': {
                let m: Record<string, unknown>;
                try {
                  m = JSON.parse(stdin.toString('utf8')) as Record<string, unknown>;
                } catch {
                  return reply({ ok: false, code: 'MANIFEST_SALAH', error: 'JSON rusak' }, 1);
                }
                const name = String(m.situs ?? '');
                const known = ['lama', ...(opts.activeSites?.() ?? [])];
                const paths = Array.isArray(m.paths) ? (m.paths as unknown[]).map(String) : [];
                if (
                  !/^[a-z0-9][a-z0-9-]{0,30}$/.test(name) ||
                  paths.some((p) => pullPathProblem(p))
                )
                  return reply(
                    { ok: false, code: 'MANIFEST_SALAH', error: 'isian tidak valid' },
                    1,
                  );
                if (!known.includes(name))
                  return reply({ ok: false, code: 'SITUS_TIDAK_ADA', error: 'tidak ada' }, 1);
                if (cmd === 'tarik-info') {
                  const rows = opts.pull?.rows?.() ?? { orders: 130, users: 12 };
                  const noDb = opts.pull?.noDb?.() === true;
                  return reply(
                    {
                      ok: true,
                      situs: {
                        name,
                        exists: true,
                        active: (opts.activeSites?.() ?? []).includes(name),
                        frozen: frozen.has(name),
                        db: noDb
                          ? null
                          : {
                              name: 'toko_db',
                              engine: 'mariadb',
                              version: '10.11.6',
                              bytes: 123456,
                              tables: Object.entries(rows).map(([t, n]) => ({
                                name: t,
                                rows: n,
                                rows_exact: true,
                                bytes: 16384,
                              })),
                            },
                        paths: paths.map((p) => ({
                          path: p,
                          exists: true,
                          files: 3,
                          bytes: 1000,
                          newest_ms: 1766000123000,
                        })),
                      },
                    },
                    0,
                  );
                }
                if (m.db === true && opts.pull?.noDb?.() === true)
                  return reply({ ok: false, code: 'DB_TIDAK_ADA', error: 'tidak ada database' }, 1);
                manifests.push(m);
                if (m.bekukan === true) frozen.add(name);
                return reply(
                  {
                    ok: true,
                    job: JOB,
                    frozen: m.bekukan === true,
                    db:
                      m.db === true
                        ? {
                            name: 'toko_db',
                            engine: 'mariadb',
                            version: '10.11.6',
                            bytes_est: 123456,
                          }
                        : null,
                    files: { count: paths.length ? 3 : 0, bytes_est: paths.length ? 1000 : 0 },
                  },
                  0,
                );
              }
              case 'tarik-selesai':
                return reply({ ok: true, frozen: frozen.size > 0 }, 0);
              case 'tarik-batal':
                frozen.clear();
                return reply({ ok: true, frozen: false }, 0);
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
    frozen,
    manifests,
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.end();
        server.close(() => r());
      }),
  };
}
export type FakeAws = Awaited<ReturnType<typeof startFakeAws>>;
