import type { Readable } from 'node:stream';
import type { Client as SshClient } from 'ssh2';
import { AppError } from '../../errors.js';

/**
 * Perintah yang boleh dikirim ke penerima di AWS (kunci SSH panel dibatasi `restrict,command=...` di sisi AWS,
 * jadi hanya perintah ini yang dikenali). Semuanya konstanta; satu-satunya argumen dinamis adalah id job
 * (16 heksadesimal, divalidasi), sehingga string perintah tidak pernah memuat input bebas.
 */
export const AWS_COMMANDS = [
  'status',
  'mulai',
  'kirim-berkas',
  'kirim-env',
  'kirim-db',
  'terapkan',
  'batal',
] as const;
export type AwsCommand = (typeof AWS_COMMANDS)[number];

const NEEDS_JOB: ReadonlySet<AwsCommand> = new Set([
  'kirim-berkas',
  'kirim-env',
  'kirim-db',
  'terapkan',
  'batal',
]);
export const JOB_RE = /^[0-9a-f]{16}$/;

export interface AwsReply {
  ok: true;
  [k: string]: unknown;
}

/** Rapikan teks dari AWS sebelum ditampilkan: tanpa karakter kontrol, dibatasi panjangnya. */
const tidy = (s: unknown): string =>
  typeof s === 'string'
    ? s
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 200)
    : '';

/** Terjemahkan kode galat penerima AWS menjadi pesan Indonesia yang menyebut apa yang terjadi dan langkah berikutnya. */
export function awsFailure(code: string | undefined, detail?: unknown): AppError {
  const d = tidy(detail);
  const more = d ? ` Pesan dari AWS: ${d}` : '';
  switch (code) {
    case 'SITUS_AKTIF':
      return new AppError(
        409,
        'aws_site_active',
        'Situs ini sedang melayani pengunjung di AWS. Menyalin menimpa data terbaru di AWS (database dan berkas). Pilih "Timpa data di AWS" bila memang ingin menimpa, atau batalkan.',
      );
    case 'SIBUK':
      return new AppError(
        409,
        'aws_busy',
        `AWS masih memproses salinan lain untuk situs ini. Tunggu beberapa menit sampai selesai, lalu coba lagi.${more}`,
      );
    case 'MANIFEST_SALAH':
      return new AppError(
        422,
        'aws_manifest',
        `AWS menolak data situs: isian tidak valid, atau domainnya dipakai situs lain di AWS. Periksa domain situs (dan domain tambahan), lalu coba lagi.${more}`,
      );
    case 'PHP_TIDAK_ADA':
      return new AppError(
        422,
        'aws_php_missing',
        `Versi PHP situs ini belum terpasang di AWS. Pasang versinya di server AWS (mis. lewat skrip install-nya), lalu coba lagi.${more}`,
      );
    case 'DISK_PENUH':
      return new AppError(
        507,
        'aws_disk_full',
        `Disk server AWS tidak cukup untuk situs ini. Kosongkan ruang di AWS atau besarkan disknya, lalu coba lagi.${more}`,
      );
    case 'JOB_TIDAK_ADA':
      return new AppError(
        409,
        'aws_job_gone',
        'AWS tidak mengenali proses salinan ini (salah atau sudah kedaluwarsa setelah 24 jam). Mulai ulang salinan dari awal.',
      );
    case 'DATA_RUSAK':
      return new AppError(
        502,
        'aws_data_corrupt',
        `Data yang diterima AWS terpotong atau rusak (koneksi putus di tengah jalan?). Coba salin ulang; bila berulang, periksa koneksi Tailscale.${more}`,
      );
    case 'IMPORT_GAGAL':
      return new AppError(
        422,
        'aws_import_failed',
        `Database AWS menolak dump. Pakai "Salin tanpa data database", lalu impor dump secara manual lewat menu Database di panel AWS.${more}`,
      );
    default:
      return new AppError(
        502,
        'aws_failed',
        `AWS gagal memproses permintaan. Coba lagi; bila berulang, periksa log di server AWS.${more}`,
      );
  }
}

export interface RunAwsOptions {
  job?: string;
  stdin?: string | Buffer | Readable;
  timeoutMs?: number;
}

const MAX_REPLY = 64 * 1024;

/**
 * Jalankan satu perintah penerima di AWS dan kembalikan balasan JSON-nya. Gagal bila balasan bukan JSON,
 * `ok` bukan true, atau exit code bukan 0 (kontrak: exit code bukan 0 bila gagal).
 */
export function runAws(
  client: SshClient,
  cmd: AwsCommand,
  opts: RunAwsOptions = {},
): Promise<AwsReply> {
  if (!AWS_COMMANDS.includes(cmd)) throw new Error('Perintah AWS tidak dikenal');
  if (NEEDS_JOB.has(cmd) && !(opts.job && JOB_RE.test(opts.job)))
    throw new Error('Id job AWS tidak valid');
  if (!NEEDS_JOB.has(cmd) && opts.job) throw new Error('Perintah ini tidak memakai id job');
  const command = opts.job ? `${cmd} ${opts.job}` : cmd;
  const timeoutMs = opts.timeoutMs ?? 60_000;

  return new Promise<AwsReply>((resolve, reject) => {
    client.exec(command, (err, channel) => {
      if (err) {
        return reject(
          new AppError(
            502,
            'aws_exec_failed',
            'Panel gagal menjalankan perintah di server AWS. Periksa koneksi Tailscale dan kunci SSH di Admin > Server AWS, lalu coba lagi.',
          ),
        );
      }
      let out = '';
      let exitCode: number | null = null;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        channel.close();
        reject(
          new AppError(
            504,
            'aws_timeout',
            `Server AWS tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik dan proses dihentikan. Periksa koneksi Tailscale, lalu coba lagi.`,
          ),
        );
      }, timeoutMs);

      channel.on('data', (c: Buffer) => {
        if (out.length < MAX_REPLY) out += c.toString('utf8');
      });
      channel.stderr.on('data', () => {}); // dikuras; isinya tidak dipakai (bisa memuat detail internal AWS)
      channel.on('exit', (code: number | null) => {
        if (typeof code === 'number') exitCode = code;
      });
      channel.on('error', () => {
        /* ditangani lewat 'close' */
      });
      channel.on('close', (code?: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const exit = typeof code === 'number' ? code : exitCode;
        const last = out
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .at(-1);
        type Raw = { ok?: unknown; code?: unknown; error?: unknown };
        let reply = null as Raw | null;
        try {
          const parsed: unknown = last ? JSON.parse(last) : null;
          if (parsed && typeof parsed === 'object') reply = parsed as Raw;
        } catch {
          reply = null;
        }
        if (!reply || typeof reply.ok !== 'boolean') {
          return reject(
            new AppError(
              502,
              'aws_bad_reply',
              'Balasan dari server AWS tidak dikenali (koneksi terputus atau penerima di AWS belum terpasang). Periksa penerima di AWS dan koneksi Tailscale, lalu coba lagi.',
            ),
          );
        }
        if (reply.ok !== true || (exit !== null && exit !== 0)) {
          return reject(
            awsFailure(typeof reply.code === 'string' ? reply.code : undefined, reply.error),
          );
        }
        resolve(reply as AwsReply);
      });

      const stdin = opts.stdin;
      if (stdin === undefined) channel.end();
      else if (typeof stdin === 'string' || Buffer.isBuffer(stdin)) channel.end(stdin);
      else {
        stdin.on('error', () => channel.close());
        stdin.pipe(channel);
      }
    });
  });
}

/** Domain yang sedang dilayani AWS (field `active_domains` dari `status`). */
export function activeDomainsOf(status: AwsReply): string[] {
  return Array.isArray(status.active_domains)
    ? status.active_domains.filter((d): d is string => typeof d === 'string').slice(0, 100)
    : [];
}

/**
 * Keadaan satu situs di AWS menurut `status.sites[]`, dicocokkan lewat `name`. Situs yang belum ada di AWS dianggap
 * tidak aktif. Hanya `active === true` yang dihitung aktif.
 */
export function awsSiteInfo(status: AwsReply, name: string): { exists: boolean; active: boolean } {
  const sites: unknown[] = Array.isArray(status.sites) ? status.sites : [];
  const s = sites.find(
    (x): x is { name: string; active?: unknown } =>
      !!x && typeof x === 'object' && (x as { name?: unknown }).name === name,
  );
  return { exists: !!s, active: s?.active === true };
}
