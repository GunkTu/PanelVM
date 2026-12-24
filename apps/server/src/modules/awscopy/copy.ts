import { randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import type { Client as SshClient } from 'ssh2';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import type { VmRow } from '../../rbac/index.js';
import { spawnRemote } from '../../ssh/exec.js';
import { MysqlDriver } from '../databases/mysql.js';
import { privOpts, withVm } from '../vms/service.js';
import {
  assertCopyable,
  buildManifest,
  hasWorkersFor,
  inspectSource,
  MAX_SEND_BYTES,
  resolveDb,
  siteNameOf,
  tarArgv,
  type DbChoice,
  type Inspection,
  type Source,
} from './plan.js';
import { awsFailure, awsSiteInfo, runAws } from './remote.js';
import { openAws } from './target.js';

/** Langkah yang bisa gagal; disimpan agar UI tahu tombol apa yang pantas ditawarkan. */
export type CopyStep =
  'periksa' | 'aktif' | 'baca' | 'mulai' | 'berkas' | 'env' | 'database' | 'terapkan';

export interface CopyRequest {
  src: Source;
  db: DbChoice;
  extraDomains: string[];
  /** undefined = ikuti saran otomatis (ada worker/jadwal di CT). */
  workers?: boolean;
  /** Hanya bila kredensial database tidak ada di .env. Tidak pernah dicatat atau disimpan. */
  dbUser?: string;
  dbPassword?: string;
  /** Admin memilih menimpa data situs yang sedang aktif di AWS. Hanya berlaku bila situs memang aktif. */
  overwrite?: boolean;
  /** Untuk audit. */
  actor: { userId: string; ip?: string };
}

export interface CopySummary {
  httpStatus: number | null;
  ssl: boolean | null;
  port: number | null;
  warnings: string[];
  /** terapkan sukses tetapi aplikasi di AWS menjawab HTTP 5xx: terpasang, bukan sukses penuh. */
  appError: boolean;
  fileBytes: number;
  dbBytes: number;
}

const STREAM_TIMEOUT_MS = 3 * 60 * 60_000;

/** Penghitung byte yang menolak kiriman melewati batas penerima (2 GB). */
class ByteCounter extends Transform {
  bytes = 0;
  failure: AppError | null = null;
  constructor(private readonly limit: number) {
    super();
  }
  override _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (e?: Error | null, d?: Buffer) => void,
  ) {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      this.failure = new AppError(
        413,
        'aws_too_large',
        'Data situs melebihi batas 2 GB per kiriman ke AWS. Kecilkan situsnya (hapus berkas besar yang tidak perlu) atau pindahkan berkas besar secara manual.',
      );
      return cb(this.failure);
    }
    cb(null, chunk);
  }
}

interface StreamJob {
  aws: SshClient;
  cmd: 'kirim-berkas' | 'kirim-db';
  job: string;
  source: Readable;
  through?: Transform[];
  /** Hentikan proses di CT bila pengiriman ke AWS gagal lebih dulu. */
  abort: () => void;
  /** Selesai (tidak pernah menolak) dengan galat proses di CT, atau null bila sukses. */
  ctOutcome: Promise<Error | null>;
}

/**
 * Alirkan keluaran proses di CT ke penerima AWS tanpa menyimpannya di disk panel. Kegagalan di sisi CT (tar atau dump
 * gagal di tengah) diperiksa SETELAH aliran selesai, karena aliran yang terpotong tetap tampak "selesai" bagi penerima.
 */
async function streamToAws(j: StreamJob): Promise<number> {
  const counter = new ByteCounter(MAX_SEND_BYTES);
  // Sambungkan manual (bukan stream.pipeline) agar kegagalan di mana pun menghancurkan seluruh rantai,
  // termasuk `counter` yang menjadi stdin ke AWS (sehingga channel ke AWS ditutup dan tidak menggantung).
  const chain: Readable[] = [j.source, ...(j.through ?? []), counter];
  for (let i = 0; i < chain.length - 1; i += 1) chain[i]!.pipe(chain[i + 1] as Transform);
  for (const st of chain)
    st.on('error', (e: Error) => {
      for (const other of chain) if (other !== st) other.destroy(e);
    });
  const awsErr = await runAws(j.aws, j.cmd, {
    job: j.job,
    stdin: counter,
    timeoutMs: STREAM_TIMEOUT_MS,
  }).then(
    () => null,
    (e: unknown) => e as Error,
  );
  if (awsErr) j.abort();
  const ctErr = await j.ctOutcome;
  if (counter.failure) throw counter.failure;
  if (ctErr) throw ctErr;
  if (awsErr) throw awsErr;
  return counter.bytes;
}

export const fmtBytes = (n: number): string =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(2)} GB`
    : n >= 1024 ** 2
      ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`;

export function saveState(
  ctx: Ctx,
  vm: VmRow,
  src: Source,
  patch: {
    dbChoice?: DbChoice;
    lastOk?: boolean;
    failedStep?: CopyStep | null;
    summary?: CopySummary | null;
  },
): void {
  const col = src.kind === 'site' ? 'site_id' : 'task_id';
  const row = ctx.db.prepare(`SELECT id FROM aws_copies WHERE ${col} = ?`).get(src.id) as
    { id: string } | undefined;
  const id = row?.id ?? randomUUID();
  if (!row)
    ctx.db
      .prepare(`INSERT INTO aws_copies (id, vm_id, ${col}) VALUES (?, ?, ?)`)
      .run(id, vm.id, src.id);
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (patch.dbChoice !== undefined) {
    sets.push('db_choice = ?');
    vals.push(JSON.stringify(patch.dbChoice));
  }
  if (patch.lastOk !== undefined) {
    sets.push('last_at = ?', 'last_ok = ?');
    vals.push(Date.now(), patch.lastOk ? 1 : 0);
  }
  if (patch.failedStep !== undefined) {
    sets.push('last_failed_step = ?');
    vals.push(patch.failedStep);
  }
  if (patch.summary !== undefined) {
    sets.push('last_summary = ?');
    vals.push(patch.summary ? JSON.stringify(patch.summary) : null);
  }
  if (sets.length)
    ctx.db.prepare(`UPDATE aws_copies SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
}

/**
 * Salin satu situs/aplikasi ke AWS. Berjalan sebagai job latar belakang. Operasi terhadap CT hanya BACA.
 * Data berkas dan database mengalir CT -> panel -> AWS tanpa disimpan; kredensial dan isi .env tidak masuk log.
 */
export async function runCopy(
  ctx: Ctx,
  vm: VmRow,
  req: CopyRequest,
  log: (text: string) => void,
): Promise<void> {
  const { src } = req;
  let step: CopyStep = 'periksa';
  let jobId: string | null = null;
  let aws: SshClient | null = null;
  const summary: CopySummary = {
    httpStatus: null,
    ssl: null,
    port: null,
    warnings: [],
    appError: false,
    fileBytes: 0,
    dbBytes: 0,
  };

  saveState(ctx, vm, src, { dbChoice: req.db });
  try {
    // 1. Periksa server AWS.
    log(`[1/7] Memeriksa server AWS...\n`);
    aws = await openAws(ctx);
    const status = await runAws(aws, 'status');
    log(`      AWS siap.\n`);

    // Pemeriksaan per situs (bukan global): situs lain yang sedang aktif tidak menghalangi salinan ini.
    const siteInfo = awsSiteInfo(status, siteNameOf(src.domain));
    const overwriting = req.overwrite === true && siteInfo.active;
    const auditOverwrite = (result: 'ok' | 'denied') =>
      ctx.audit.record({
        userId: req.actor.userId,
        vmId: vm.id,
        ip: req.actor.ip,
        action: 'awscopy.overwrite',
        target: src.domain,
        result,
        meta: { overwrite: result === 'ok' },
      });
    if (siteInfo.active && !overwriting) {
      // Belum ada yang dikirim ke AWS dan CT belum dibaca. Admin harus memilih "Timpa data di AWS" secara eksplisit.
      auditOverwrite('denied');
      throw awsFailure('SITUS_AKTIF');
    }
    if (overwriting) {
      auditOverwrite('ok');
      log(
        '      Situs ini sedang melayani pengunjung di AWS; atas pilihan admin, data di AWS (database dan berkas) akan ditimpa.\n',
      );
    }

    // 2. Baca situs di CT (hanya baca).
    step = 'baca';
    log(`[2/7] Membaca situs ${src.title} di CT (hanya baca)...\n`);
    const hasWorkers = hasWorkersFor(ctx, vm, src);
    const insp: Inspection = await withVm(ctx, vm, (lease) =>
      inspectSource(vm, lease, src, { hasWorkers }),
    );
    for (const w of insp.warnings) log(`      Peringatan: ${w}\n`);
    summary.warnings.push(...insp.warnings);
    const db = resolveDb(req.db, insp);
    assertCopyable(db, insp);
    summary.fileBytes = insp.fileBytes;
    summary.dbBytes =
      db.name && db.copy ? (insp.databases.find((d) => d.name === db.name)?.sizeBytes ?? 0) : 0;
    const size = summary.fileBytes + summary.dbBytes;
    log(
      `      Berkas ± ${fmtBytes(summary.fileBytes)}; database ${
        db.name
          ? `"${db.name}" ${db.copy ? `± ${fmtBytes(summary.dbBytes)}` : '(disiapkan, data manual)'}`
          : 'tidak ada'
      }.\n`,
    );

    if (src.php && Array.isArray(status.php_versions) && !status.php_versions.includes(src.php))
      throw awsFailure('PHP_TIDAK_ADA', `PHP ${src.php} tidak ada di AWS.`);
    if (typeof status.disk_free === 'number' && size > 0 && status.disk_free < size * 2)
      throw awsFailure(
        'DISK_PENUH',
        `Sisa ${fmtBytes(status.disk_free)}, dibutuhkan sekitar ${fmtBytes(size * 2)}.`,
      );

    // 3. Mulai job di AWS.
    step = 'mulai';
    log(`[3/7] Menyiapkan salinan di AWS...\n`);
    const manifest = buildManifest({
      src,
      extraDomains: req.extraDomains,
      workers: req.workers ?? (src.type === 'laravel' && hasWorkers),
      ...(overwriting ? { overwrite: true } : {}),
      db,
      dbEngineLabel: insp.dbEngine
        ? `${insp.dbEngine.flavor} ${insp.dbEngine.version}`.trim()
        : 'mysql',
      ...(req.dbUser ? { dbUser: req.dbUser } : {}),
      ...(req.dbPassword ? { dbPassword: req.dbPassword } : {}),
      size,
    });
    const started = await runAws(aws, 'mulai', { stdin: JSON.stringify(manifest) });
    const job = String(started.job ?? '');
    jobId = job;
    for (const w of Array.isArray(started.warnings) ? started.warnings : [])
      log(`      Peringatan AWS: ${String(w).slice(0, 200)}\n`);

    // 4. Berkas.
    step = 'berkas';
    log(`[4/7] Mengirim berkas situs (tar.gz)...\n`);
    const sentFiles = await withVm(ctx, vm, async (lease) => {
      const { channel, done } = await spawnRemote(lease.client, tarArgv(src), {
        ...privOpts(vm),
        onStdout: () => {},
        timeoutMs: STREAM_TIMEOUT_MS,
      });
      channel.removeAllListeners('data');
      return streamToAws({
        aws: aws!,
        cmd: 'kirim-berkas',
        job,
        source: channel as unknown as Readable,
        abort: () => channel.close(),
        ctOutcome: done.then(
          (r) => {
            if (r.code === 0) return null;
            if (r.code === 1) {
              log(
                '      Peringatan: sebagian berkas berubah saat dibaca (situs sedang berjalan).\n',
              );
              return null;
            }
            return new AppError(
              422,
              'aws_tar_failed',
              `Pengarsipan berkas di CT gagal${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}. Periksa izin dan ruang disk di CT, lalu coba lagi.`,
            );
          },
          (e: unknown) => e as Error,
        ),
      });
    });
    log(`      Terkirim ${fmtBytes(sentFiles)}.\n`);

    // 5. .env.
    step = 'env';
    if (insp.envPresent) {
      log(`[5/7] Mengirim .env...\n`);
      await runAws(aws, 'kirim-env', { job, stdin: insp.envContent });
    } else {
      log(`[5/7] Tidak ada .env, dilewati.\n`);
    }

    // 6. Database.
    step = 'database';
    if (db.name && db.copy) {
      log(`[6/7] Mengirim database "${db.name}" (dump terkompresi)...\n`);
      const sentDb = await withVm(ctx, vm, async (lease) => {
        const driver = new MysqlDriver(lease.client, privOpts(vm));
        const { stream, done } = await driver.exportSql(db.name!);
        return streamToAws({
          aws: aws!,
          cmd: 'kirim-db',
          job,
          source: stream,
          through: [createGzip()],
          abort: () => stream.destroy(),
          ctOutcome: done.then(
            () => null,
            (e: unknown) => e as Error,
          ),
        });
      });
      log(`      Terkirim ${fmtBytes(sentDb)}.\n`);
    } else {
      log(`[6/7] Data database tidak disalin${db.name ? ' (disiapkan kosong di AWS)' : ''}.\n`);
    }

    // 7. Terapkan.
    step = 'terapkan';
    log(`[7/7] Menerapkan di AWS (mengganti salinan lama, membuat situs, tes)...\n`);
    const applied = await runAws(aws, 'terapkan', { job, timeoutMs: 2 * 60 * 60_000 });
    jobId = null; // sudah diterapkan: tidak ada yang perlu dibatalkan
    summary.httpStatus = typeof applied.http_status === 'number' ? applied.http_status : null;
    summary.ssl = typeof applied.ssl === 'boolean' ? applied.ssl : null;
    summary.port = typeof applied.port === 'number' ? applied.port : null;
    for (const w of Array.isArray(applied.warnings) ? applied.warnings : []) {
      const t = String(w).slice(0, 200);
      summary.warnings.push(t);
      log(`      Peringatan AWS: ${t}\n`);
    }
    summary.appError = summary.httpStatus !== null && summary.httpStatus >= 500;
    if (summary.appError) {
      const w = `Salinan terpasang di AWS, tetapi aplikasinya menjawab HTTP ${summary.httpStatus} (error). Ini bukan sukses penuh: periksa log aplikasi dan isi .env di AWS.`;
      summary.warnings.push(w);
      log(`\n[PERINGATAN] ${w}\n`);
    }
    log(
      `\n${summary.appError ? 'Selesai dengan peringatan' : 'Selesai'}. Tes lokal di AWS: HTTP ${summary.httpStatus ?? '?'}${summary.port ? `, port ${summary.port}` : ''}.\n`,
    );
    if (summary.ssl === false)
      log(
        'SSL belum terpasang di AWS untuk domain ini: pasang Cloudflare Origin Certificate di panel AWS.\n',
      );
    saveState(ctx, vm, src, { lastOk: true, failedStep: null, summary });
  } catch (e) {
    // SITUS_AKTIF bukan kegagalan umum: UI menawarkan pilihan timpa/batal, jadi dicatat sebagai langkah tersendiri.
    if (e instanceof AppError && e.code === 'aws_site_active') step = 'aktif';
    saveState(ctx, vm, src, {
      lastOk: false,
      failedStep: step,
      summary: { ...summary, warnings: summary.warnings },
    });
    if (jobId && aws) {
      // Bersihkan kiriman sementara di AWS; salinan lama tetap utuh karena belum diganti.
      await runAws(aws, 'batal', { job: jobId }).catch(() => {});
      log('\nKiriman sementara di AWS dibatalkan; salinan lama (bila ada) tidak berubah.\n');
    }
    if (step === 'database')
      log(
        '\nLangkah database gagal. Anda bisa memilih "Salin tanpa data database", atau mengunduh dump (.sql.gz) lalu mengimpornya lewat menu Database di panel AWS.\n',
      );
    throw e;
  } finally {
    aws?.end();
  }
}
