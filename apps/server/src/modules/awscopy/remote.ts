import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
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
  // Arah balik (AWS ke rumah); kontraknya di docs/PROMPT-AGENT-AWS-TARIK.md.
  'tarik-info',
  'tarik-mulai',
  'tarik-db',
  'tarik-berkas',
  'tarik-selesai',
  'tarik-batal',
] as const;
export type AwsCommand = (typeof AWS_COMMANDS)[number];

const NEEDS_JOB: ReadonlySet<AwsCommand> = new Set([
  'kirim-berkas',
  'kirim-env',
  'kirim-db',
  'terapkan',
  'batal',
  'tarik-db',
  'tarik-berkas',
  'tarik-selesai',
  'tarik-batal',
]);
/** Perintah yang keluarannya biner: hanya lewat pullFromAws, tidak pernah runAws. */
const STREAMING: ReadonlySet<AwsCommand> = new Set(['tarik-db', 'tarik-berkas']);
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
    case 'SITUS_TIDAK_ADA':
      return new AppError(
        404,
        'aws_site_missing',
        `Situs ini belum ada di AWS, jadi tidak ada yang bisa ditarik. Salin situsnya ke AWS dulu, atau periksa nama situs di panel AWS.${more}`,
      );
    case 'DB_TIDAK_ADA':
      return new AppError(
        422,
        'aws_db_missing',
        `Situs ini tidak punya database di AWS. Matikan pilihan "Tarik database", atau salin situsnya ke AWS dengan database lebih dulu.${more}`,
      );
    case 'BEKU_GAGAL':
      return new AppError(
        502,
        'aws_freeze_failed',
        `AWS tidak bisa membekukan situs ini (mode pemeliharaan), jadi penarikan dihentikan dan situs tetap melayani pengunjung di AWS. Periksa panel AWS, atau tarik tanpa pembekuan bila Anda yakin tidak ada data masuk.${more}`,
      );
    case 'DUMP_GAGAL':
      return new AppError(
        502,
        'aws_dump_failed',
        `AWS gagal membuat dump database. Periksa database dan ruang disk di server AWS, lalu coba lagi.${more}`,
      );
    case 'TAR_GAGAL':
      return new AppError(
        502,
        'aws_tar_failed_pull',
        `AWS gagal mengarsipkan berkas. Periksa folder situs dan ruang disk di server AWS, lalu coba lagi.${more}`,
      );
    case 'DATA_TIDAK_ADA':
      return new AppError(
        409,
        'aws_no_data',
        `AWS tidak punya data untuk bagian ini pada proses tarik tersebut. Mulai ulang penarikan dari awal.${more}`,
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
  if (STREAMING.has(cmd)) throw new Error('Perintah ini mengalirkan data biner: pakai pullFromAws');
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
export function awsSiteInfo(
  status: AwsReply,
  name: string,
): { exists: boolean; active: boolean; frozen: boolean } {
  const sites: unknown[] = Array.isArray(status.sites) ? status.sites : [];
  const s = sites.find(
    (x): x is { name: string; active?: unknown; frozen?: unknown } =>
      !!x && typeof x === 'object' && (x as { name?: unknown }).name === name,
  );
  return { exists: !!s, active: s?.active === true, frozen: s?.frozen === true };
}

export interface PullResult {
  bytes: number;
  sha256: string;
}

export interface PullOptions {
  timeoutMs: number;
  /** Batas byte; melewatinya menghentikan aliran dengan galat `onLimit`. */
  maxBytes: number;
  onLimit: AppError;
}

type Trailer = {
  ok?: unknown;
  code?: unknown;
  error?: unknown;
  bytes?: unknown;
  sha256?: unknown;
};

/** Baca trailer JSON dari baris terakhir yang tidak kosong; null bila tidak ada atau bukan JSON objek. */
function parseTrailer(text: string): Trailer | null {
  const last = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  try {
    const parsed: unknown = last ? JSON.parse(last) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Trailer) : null;
  } catch {
    return null;
  }
}

/**
 * Ambil aliran biner dari AWS (`tarik-db` atau `tarik-berkas`). stdout adalah data murni; kegagalan hanya bisa
 * diketahui dari exit code dan trailer JSON di baris terakhir stderr (`{"ok":true,"bytes":N,"sha256":"..."}`).
 * `finished` baru selesai bila exit code 0, trailer ok, dan jumlah byte serta SHA-256 yang DITERIMA panel cocok
 * dengan trailer. Pemanggil tidak boleh memakai data sebelum `finished` selesai; bila `finished` gagal, data
 * yang sudah mengalir harus dibuang.
 */
export function pullFromAws(
  client: SshClient,
  cmd: 'tarik-db' | 'tarik-berkas',
  job: string,
  opts: PullOptions,
): Promise<{ stream: Readable; finished: Promise<PullResult>; abort: (reason: AppError) => void }> {
  if (!STREAMING.has(cmd)) throw new Error('Perintah AWS tidak dikenal');
  if (!JOB_RE.test(job)) throw new Error('Id job AWS tidak valid');
  return new Promise((resolveStart, rejectStart) => {
    client.exec(`${cmd} ${job}`, (err, channel) => {
      if (err) {
        return rejectStart(
          new AppError(
            502,
            'aws_exec_failed',
            'Panel gagal menjalankan perintah di server AWS. Periksa koneksi Tailscale dan kunci SSH di Admin > Server AWS, lalu coba lagi.',
          ),
        );
      }
      const hash = createHash('sha256');
      let bytes = 0;
      let digest = '';
      let limitHit = false;
      let abortReason: AppError | null = null;
      // Hash dan hitungan dikerjakan di jalur data yang sama dengan yang dibaca pemanggil (pipe, dengan backpressure),
      // sehingga nilainya pasti mencakup SEMUA byte yang sampai ke pemanggil.
      let dataDone!: () => void;
      const allData = new Promise<void>((r) => (dataDone = r));
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > opts.maxBytes) {
            limitHit = true;
            channel.close();
            return cb(opts.onLimit);
          }
          hash.update(chunk);
          cb(null, chunk);
        },
        flush(cb) {
          digest = hash.digest('hex');
          dataDone();
          cb();
        },
      });
      let errText = '';
      let exitCode: number | null = null;
      let settled = false;
      const closed = new Promise<number | null>((resolve) => {
        channel.on('close', (code?: number | null) =>
          resolve(typeof code === 'number' ? code : exitCode),
        );
      });
      channel.on('exit', (code: number | null) => {
        if (typeof code === 'number') exitCode = code;
      });
      channel.on('error', () => {
        /* ditangani lewat 'close' */
      });
      channel.stderr.on('data', (c: Buffer) => {
        // Hanya ekor stderr yang dibutuhkan (trailer ada di baris terakhir).
        errText = (errText + c.toString('utf8')).slice(-8 * 1024);
      });
      meter.on('error', () => {}); // galat sampai ke pemanggil lewat pipe/finished; jangan sampai tak ada pendengar
      channel.pipe(meter);

      const finished = new Promise<PullResult>((resolve, reject) => {
        const fail = (e: AppError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          meter.destroy(e);
          reject(e);
        };
        const timer = setTimeout(() => {
          channel.close();
          fail(
            new AppError(
              504,
              'aws_timeout',
              `Server AWS tidak selesai mengirim data dalam ${Math.round(opts.timeoutMs / 1000)} detik dan proses dihentikan. Periksa koneksi Tailscale, lalu coba lagi.`,
            ),
          );
        }, opts.timeoutMs);
        void closed.then(async (exit) => {
          if (abortReason) return fail(abortReason);
          if (limitHit) return fail(opts.onLimit);
          // Data biasanya sudah habis saat channel menutup; beri waktu singkat bila pemanggil masih membaca.
          await Promise.race([allData, new Promise((r) => setTimeout(r, 15_000))]);
          if (settled) return;
          if (!digest) return fail(awsFailure('DATA_RUSAK'));
          const t = parseTrailer(errText);
          if (!t || typeof t.ok !== 'boolean')
            return fail(
              new AppError(
                502,
                'aws_bad_reply',
                'Balasan dari server AWS tidak lengkap (koneksi terputus di tengah pengiriman, atau penerima di AWS belum mendukung perintah tarik). Periksa penerima di AWS dan koneksi Tailscale, lalu coba lagi.',
              ),
            );
          if (t.ok !== true || (exit !== null && exit !== 0))
            return fail(awsFailure(typeof t.code === 'string' ? t.code : undefined, t.error));
          if (t.bytes !== bytes || t.sha256 !== digest) return fail(awsFailure('DATA_RUSAK'));
          settled = true;
          clearTimeout(timer);
          resolve({ bytes, sha256: digest });
        });
      });
      finished.catch(() => {}); // pemanggil yang menangani; hindari unhandled rejection
      resolveStart({
        stream: meter,
        finished,
        // Hentikan proses di AWS (mis. karena penulisan di CT gagal) supaya tidak menggantung menunggu pembaca.
        abort: (reason) => {
          abortReason ??= reason;
          channel.close();
        },
      });
    });
  });
}
