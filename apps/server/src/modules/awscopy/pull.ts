import { randomBytes } from 'node:crypto';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import type { Client as SshClient } from 'ssh2';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import type { VmRow } from '../../rbac/index.js';
import { execRemote, spawnRemote } from '../../ssh/exec.js';
import { MysqlDriver } from '../databases/mysql.js';
import { privOpts, withVm } from '../vms/service.js';
import { envDatabase, parseDotenv } from './dotenv.js';
import { fmtBytes } from './copy.js';
import { DB_NAME_RE, MAX_SEND_BYTES, siteNameOf, type Source } from './plan.js';
import { DumpGuard, unsafeDump, validatePullPaths } from './pullguard.js';
import { awsFailure, awsSiteInfo, pullFromAws, runAws, type PullResult } from './remote.js';
import { loadTarget, openAws } from './target.js';

/** Folder sementara di CT (0700, milik root) untuk data yang baru diterima dari AWS sebelum diterapkan. */
export const STAGE_DIR = '/var/tmp/panelvm-tarik';
/** Cadangan database CT sebelum ditimpa. Tidak dihapus otomatis. */
export const BACKUP_DIR = '/var/backups/panelvm';
const STREAM_TIMEOUT_MS = 3 * 60 * 60_000;
/** Pengguna web di CT; berkas hasil tarik diekstrak dengan hak ini agar tidak bisa menulis di luar hak aplikasi. */
const WEB_USER = 'www-data';

export interface AwsTable {
  name: string;
  rows: number;
  rowsExact: boolean;
  bytes: number;
}

export interface PullPlan {
  source: {
    kind: Source['kind'];
    id: string;
    title: string;
    domain: string;
    type: Source['type'];
    rootPath: string;
  };
  awsName: string;
  aws: {
    configured: boolean;
    approved: boolean;
    reachable: boolean;
    siteExists: boolean;
    siteActive: boolean;
    frozen: boolean;
    error: string | null;
  };
  awsDb: { name: string; engine: string; version: string; bytes: number } | null;
  awsPaths: {
    path: string;
    exists: boolean;
    files: number;
    bytes: number;
    newestMs: number | null;
  }[];
  home: {
    engine: { flavor: string; version: string; managed: boolean; problem?: string } | null;
    databases: string[];
    database: string | null;
    tables: AwsTable[];
    /** Keadaan folder/berkas yang sama di CT (hanya baca), untuk dibandingkan dengan awsPaths. */
    paths: {
      path: string;
      exists: boolean;
      files: number;
      bytes: number;
      newestMs: number | null;
    }[];
  };
  /** Perbandingan jumlah baris per tabel, urut dari selisih terbesar. */
  compare: {
    table: string;
    aws: number | null;
    home: number | null;
    awsExact: boolean;
    homeExact: boolean;
  }[];
  suggestion: {
    paths: string[];
    sinceMs: number | null;
    sinceAt: number | null;
    database: string | null;
  };
  /** Yang dipakai untuk pratinjau ini (saran bawaan bila admin belum mengisi). */
  applied: { paths: string[]; sinceMs: number | null };
  warnings: string[];
}

export interface PullQuery {
  /** undefined = pakai saran bawaan (mis. storage/app untuk Laravel). */
  paths?: string[];
  /** undefined = pakai saran (sejak salinan sukses terakhir); null = semua berkas. */
  sinceMs?: number | null;
  database: string | null;
}

/** Saran bawaan dialog: folder data umum per jenis situs, dan "sejak" dari salinan sukses terakhir (dikurangi 5 menit). */
export function pullDefaults(
  ctx: Ctx,
  src: Source,
): { paths: string[]; sinceMs: number | null; sinceAt: number | null } {
  const last = ctx.db
    .prepare(
      `SELECT last_at, last_ok FROM aws_copies WHERE ${src.kind === 'site' ? 'site_id' : 'task_id'} = ?`,
    )
    .get(src.id) as { last_at: number | null; last_ok: number | null } | undefined;
  const sinceAt = last?.last_ok === 1 && last.last_at ? last.last_at : null;
  return {
    paths: src.type === 'laravel' ? ['storage/app'] : [],
    sinceMs: sinceAt ? sinceAt - 5 * 60_000 : null,
    sinceAt,
  };
}

/** Penerima lama menjawab perintah tak dikenal dengan galat umum atau tanpa balasan JSON. */
export async function needTarik<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof AppError && (e.code === 'aws_failed' || e.code === 'aws_bad_reply'))
      throw new AppError(
        502,
        'aws_pull_unsupported',
        'Penerima di server AWS belum mendukung perintah tarik (atau menolaknya). Pasang pembaruan penerima di AWS (lihat docs/PROMPT-AGENT-AWS-TARIK.md), lalu coba lagi.',
      );
    throw e;
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 200) : '');

function parseAwsTables(v: unknown): AwsTable[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 500).flatMap((t: unknown) => {
    if (!t || typeof t !== 'object') return [];
    const o = t as Record<string, unknown>;
    const name = str(o.name);
    if (!name) return [];
    return [
      {
        name,
        rows: num(o.rows),
        rowsExact: o.rows_exact === true,
        bytes: num(o.bytes),
      } satisfies AwsTable,
    ];
  });
}

const quoteIdent = (n: string): string => {
  if (n.includes('\0') || n.length === 0 || n.length > 64)
    throw new Error('Nama tabel tidak valid');
  return `\`${n.replace(/`/g, '``')}\``;
};

/** Jumlah baris per tabel di database CT: tepat untuk tabel kecil (< 64 MB), perkiraan untuk yang besar. */
export async function homeTableCounts(driver: MysqlDriver, database: string): Promise<AwsTable[]> {
  const meta = await driver.query(
    database,
    "SELECT table_name, IFNULL(table_rows, 0), IFNULL(data_length, 0) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY data_length DESC LIMIT 500",
  );
  const tables: AwsTable[] = meta.rows.map((r) => ({
    name: r[0] ?? '',
    rows: Number(r[1]) || 0,
    rowsExact: false,
    bytes: Number(r[2]) || 0,
  }));
  const small = tables.filter((t) => t.name && t.bytes < 64 * 1024 * 1024);
  for (let i = 0; i < small.length; i += 40) {
    const chunk = small.slice(i, i + 40);
    const sql = chunk
      .map((t, k) => `SELECT ${k} AS i, COUNT(*) AS n FROM ${quoteIdent(t.name)}`)
      .join(' UNION ALL ');
    const r = await driver.query(database, sql).catch(() => null);
    if (!r) continue;
    for (const row of r.rows) {
      const t = chunk[Number(row[0])];
      if (t) {
        t.rows = Number(row[1]) || 0;
        t.rowsExact = true;
      }
    }
  }
  return tables;
}

/** Nama database dari .env di CT (hanya baca); null bila tidak ada atau bukan MySQL. */
async function envDbName(vm: VmRow, client: SshClient, src: Source): Promise<string | null> {
  if (!src.envPath) return null;
  const r = await execRemote(client, ['cat', '--', src.envPath], {
    ...privOpts(vm),
    timeoutMs: 20_000,
    maxBytes: 256 * 1024,
  }).catch(() => null);
  if (!r || r.code !== 0 || r.truncated) return null;
  const d = envDatabase(parseDotenv(r.stdout));
  return d && d.engine === 'mysql' ? d.database : null;
}

/**
 * Ringkasan folder atau berkas di CT (jumlah berkas, ukuran, waktu ubah terbaru), hanya baca. Path berupa folder
 * ATAU satu berkas (mis. store.php). `find` dijalankan dengan argv tetap; path sudah divalidasi dan folder situs
 * berasal dari database panel (SAFE_ROOT_RE).
 */
async function homePathStats(
  vm: VmRow,
  client: SshClient,
  src: Source,
  paths: string[],
): Promise<PullPlan['home']['paths']> {
  const out: PullPlan['home']['paths'] = [];
  for (const path of paths) {
    let files = 0;
    let bytes = 0;
    let newest = 0;
    let rest = '';
    const onLine = (l: string) => {
      const [t, s] = l.split(' ');
      const ms = Math.round(Number.parseFloat(t ?? '') * 1000);
      if (!Number.isFinite(ms)) return;
      files += 1;
      bytes += Number(s) || 0;
      if (ms > newest) newest = ms;
    };
    const r = await execRemote(
      client,
      ['find', `${src.rootPath}/${path}`, '-type', 'f', '-printf', '%T@ %s\n'],
      {
        ...privOpts(vm),
        timeoutMs: 60_000,
        onStdout: (c) => {
          const parts = (rest + c.toString('utf8')).split('\n');
          rest = parts.pop() ?? '';
          parts.forEach(onLine);
        },
      },
    ).catch(() => null);
    if (rest) onLine(rest);
    out.push({
      path,
      exists: !!r && (r.code === 0 || files > 0),
      files,
      bytes,
      newestMs: newest || null,
    });
  }
  return out;
}

/**
 * Pratinjau "Tarik dari AWS": keadaan situs di AWS, keadaan database di CT, dan selisih jumlah baris per tabel.
 * Hanya baca di kedua sisi. Gagal menjangkau AWS tidak menggagalkan pratinjau.
 */
export async function planPull(ctx: Ctx, vm: VmRow, src: Source, q: PullQuery): Promise<PullPlan> {
  const t = loadTarget(ctx.db);
  const awsName = siteNameOf(src.domain);
  const warnings: string[] = [];
  const def = pullDefaults(ctx, src);
  const paths = q.paths ?? def.paths;
  const sinceMs = q.sinceMs === undefined ? def.sinceMs : q.sinceMs;
  const aws: PullPlan['aws'] = {
    configured: !!t,
    approved: !!t?.host_key_fingerprint,
    reachable: false,
    siteExists: false,
    siteActive: false,
    frozen: false,
    error: null,
  };
  let awsDb: PullPlan['awsDb'] = null;
  let awsTables: AwsTable[] = [];
  let awsPaths: PullPlan['awsPaths'] = [];

  if (t?.host_key_fingerprint) {
    try {
      const client = await openAws(ctx);
      try {
        const st = await runAws(client, 'status', { timeoutMs: 20_000 });
        const site = awsSiteInfo(st, awsName);
        aws.reachable = true;
        aws.siteExists = site.exists;
        aws.siteActive = site.active;
        aws.frozen = site.frozen;
        if (site.exists) {
          const info = await needTarik(
            runAws(client, 'tarik-info', {
              timeoutMs: 120_000,
              stdin: JSON.stringify({ situs: awsName, paths, since: sinceMs }),
            }),
          );
          const s = (info.situs ?? {}) as Record<string, unknown>;
          const d = s.db && typeof s.db === 'object' ? (s.db as Record<string, unknown>) : null;
          if (d) {
            awsDb = {
              name: str(d.name),
              engine: str(d.engine),
              version: str(d.version),
              bytes: num(d.bytes),
            };
            awsTables = parseAwsTables(d.tables);
          }
          awsPaths = (Array.isArray(s.paths) ? s.paths : []).flatMap((p: unknown) => {
            if (!p || typeof p !== 'object') return [];
            const o = p as Record<string, unknown>;
            return [
              {
                path: str(o.path),
                exists: o.exists === true,
                files: num(o.files),
                bytes: num(o.bytes),
                newestMs: typeof o.newest_ms === 'number' ? o.newest_ms : null,
              },
            ];
          });
        }
      } finally {
        client.end();
      }
    } catch (e) {
      aws.error = e instanceof AppError ? e.message : 'Server AWS tidak bisa dijangkau.';
    }
  }

  // Sisi CT (hanya baca).
  const home: PullPlan['home'] = {
    engine: null,
    databases: [],
    database: null,
    tables: [],
    paths: [],
  };
  let suggestedDb: string | null = null;
  const awsHasNoDb = aws.reachable && aws.siteExists && !aws.error && !awsDb;
  // Situs tanpa database di AWS (mis. data hanya di berkas PHP) tidak perlu membaca database CT sama sekali:
  // CT bahkan boleh tidak punya MySQL/MariaDB, dan itu bukan masalah.
  try {
    await withVm(ctx, vm, async (lease) => {
      if (paths.length > 0) home.paths = await homePathStats(vm, lease.client, src, paths);
      if (awsHasNoDb) return;
      const driver = new MysqlDriver(lease.client, privOpts(vm));
      const info = await driver.info();
      home.engine = {
        flavor: info.flavor,
        version: info.version,
        managed: info.managed,
        ...(info.problem ? { problem: info.problem } : {}),
      };
      if (!info.managed) return;
      home.databases = (await driver.listDatabases()).map((d) => d.name);
      const fromEnv = await envDbName(vm, lease.client, src);
      const prev = ctx.db
        .prepare(
          `SELECT db_choice FROM aws_copies WHERE ${src.kind === 'site' ? 'site_id' : 'task_id'} = ?`,
        )
        .get(src.id) as { db_choice: string | null } | undefined;
      const prevName = ((): string | null => {
        try {
          const parsed = prev?.db_choice
            ? (JSON.parse(prev.db_choice) as { name?: unknown })
            : null;
          return typeof parsed?.name === 'string' ? parsed.name : null;
        } catch {
          return null;
        }
      })();
      const pick = [q.database, fromEnv, prevName].find(
        (n): n is string => !!n && home.databases.includes(n),
      );
      suggestedDb = pick ?? null;
      home.database = q.database && home.databases.includes(q.database) ? q.database : suggestedDb;
      if (home.database) home.tables = await homeTableCounts(driver, home.database);
    });
  } catch (e) {
    warnings.push(
      e instanceof AppError
        ? `CT tidak bisa dibaca: ${e.message}`
        : 'CT tidak bisa dibaca sekarang.',
    );
  }

  if (awsDb && home.engine && awsDb.engine && home.engine.flavor !== awsDb.engine.toLowerCase())
    warnings.push(
      `Jenis database berbeda: AWS memakai ${awsDb.engine} ${awsDb.version}, CT memakai ${home.engine.flavor} ${home.engine.version}. Dump dari satu jenis kadang tidak bisa diimpor ke jenis lain; bila gagal, database di CT dikembalikan dari cadangan.`,
    );
  if (awsDb && !home.database)
    warnings.push(
      'Pilih database di CT yang akan ditimpa. Database harus sudah ada; panel tidak membuatnya.',
    );

  // Perbandingan jumlah baris per tabel.
  const byName = new Map<string, PullPlan['compare'][number]>();
  for (const a of awsTables)
    byName.set(a.name, {
      table: a.name,
      aws: a.rows,
      home: null,
      awsExact: a.rowsExact,
      homeExact: false,
    });
  for (const h of home.tables) {
    const cur = byName.get(h.name);
    if (cur) {
      cur.home = h.rows;
      cur.homeExact = h.rowsExact;
    } else
      byName.set(h.name, {
        table: h.name,
        aws: null,
        home: h.rows,
        awsExact: false,
        homeExact: h.rowsExact,
      });
  }
  const compare = [...byName.values()]
    .sort(
      (a, b) =>
        Math.abs((b.aws ?? 0) - (b.home ?? 0)) - Math.abs((a.aws ?? 0) - (a.home ?? 0)) ||
        a.table.localeCompare(b.table),
    )
    .slice(0, 200);

  return {
    source: {
      kind: src.kind,
      id: src.id,
      title: src.title,
      domain: src.domain,
      type: src.type,
      rootPath: src.rootPath,
    },
    awsName,
    aws,
    awsDb,
    awsPaths,
    home,
    compare,
    suggestion: {
      paths: def.paths,
      sinceMs: def.sinceMs,
      sinceAt: def.sinceAt,
      database: suggestedDb,
    },
    applied: { paths, sinceMs },
    warnings,
  };
}

export interface PullRequest {
  src: Source;
  /** Database di CT yang ditimpa; null = database tidak ditarik. */
  homeDb: string | null;
  paths: string[];
  /** Hanya berkas dengan mtime >= nilai ini (ms) yang ditarik; null = semua berkas di path. */
  sinceMs: number | null;
  freeze: boolean;
  actor: { userId: string; ip?: string };
}

const sh = (script: string, ...args: string[]): string[] => ['sh', '-c', script, 'sh', ...args];
const WRITE_FILE = 'umask 077 && cat > "$1"';

/** Sebar satu aliran ke beberapa tujuan dengan backpressure (dipakai agar penjaga dump membaca aliran yang sama). */
function tee(src: Readable, dests: Writable[]): void {
  src.on('data', (c: Buffer) => {
    let blocked = 0;
    for (const d of dests) {
      if (!d.write(c)) {
        blocked += 1;
        d.once('drain', () => {
          blocked -= 1;
          if (blocked === 0) src.resume();
        });
      }
    }
    if (blocked > 0) src.pause();
  });
  src.on('end', () => dests.forEach((d) => d.end()));
  src.on('error', (e) => dests.forEach((d) => d.destroy(e)));
}

const firstLine = (s: string, n = 200): string => s.trim().split('\n')[0]?.slice(0, n) ?? '';

/**
 * Terima satu aliran dari AWS dan tulis ke berkas sementara di CT. Berkas baru boleh dipakai setelah aliran
 * terverifikasi sepenuhnya (exit code, trailer, jumlah byte, SHA-256) dan ukuran/gzip di CT diperiksa.
 */
async function receiveToCt(a: {
  vm: VmRow;
  client: SshClient;
  aws: SshClient;
  cmd: 'tarik-db' | 'tarik-berkas';
  job: string;
  path: string;
  guard: boolean;
}): Promise<PullResult> {
  const opts = privOpts(a.vm);
  const pull = await pullFromAws(a.aws, a.cmd, a.job, {
    timeoutMs: STREAM_TIMEOUT_MS,
    maxBytes: MAX_SEND_BYTES,
    onLimit: new AppError(
      413,
      'aws_too_large',
      'Data dari AWS melebihi batas 2 GB per penarikan. Kurangi cakupan (pilih folder lebih sedikit atau hanya berkas yang baru) lalu coba lagi.',
    ),
  });
  // Pembaca dipasang SEGERA (sebelum menunggu apa pun): aliran bisa dihancurkan dengan galat (mis. checksum salah)
  // kapan saja setelah ini, dan galat itu harus sampai ke semua tujuan agar tidak ada yang menggantung.
  const toCt = new PassThrough();
  toCt.on('error', () => {}); // galatnya ditangani lewat finished/guard; jangan jadi uncaught saat belum ada pembaca
  let writer: Awaited<ReturnType<typeof spawnRemote>> | null = null;
  const stop = (e: AppError) => {
    pull.abort(e);
    writer?.channel.close();
  };
  const dests: Writable[] = [toCt];
  let guardOutcome: Promise<AppError | null> = Promise.resolve(null);
  if (a.guard) {
    const gunzip = createGunzip();
    const guard = new DumpGuard();
    gunzip.pipe(guard);
    dests.push(gunzip);
    guardOutcome = new Promise((resolve) => {
      const fail = (e: Error) => {
        const err =
          e instanceof AppError
            ? e
            : new AppError(
                502,
                'aws_data_corrupt',
                'Dump dari AWS bukan berkas gzip yang valid (terpotong atau rusak). Coba lagi; bila berulang, periksa dump di server AWS.',
              );
        stop(err);
        resolve(err);
      };
      gunzip.on('error', fail);
      guard.on('error', fail);
      guard.on('finish', () => resolve(guard.violation ? unsafeDump(guard.violation) : null));
    });
  }
  tee(pull.stream, dests);
  try {
    writer = await spawnRemote(a.client, sh(WRITE_FILE, a.path), {
      ...opts,
      stdin: toCt,
      timeoutMs: STREAM_TIMEOUT_MS,
    });
  } catch (e) {
    pull.abort(e as AppError);
    await pull.finished.catch(() => {});
    throw e;
  }
  const w = writer;
  // Aliran sudah dihancurkan sebelum writer terpasang: tutup channel-nya agar tidak menunggu EOF selamanya.
  if (toCt.destroyed && !toCt.writableFinished) w.channel.close();
  toCt.once('close', () => {
    if (!toCt.writableFinished) w.channel.close();
  });
  // Penulisan di CT berhenti lebih dulu (mis. disk penuh) sementara AWS masih mengirim: hentikan alirannya,
  // jika tidak ia menggantung menunggu pembaca sampai batas waktu.
  let pullSettled = false;
  void pull.finished.then(
    () => (pullSettled = true),
    () => (pullSettled = true),
  );
  void w.done.then(
    (r) => {
      if (!pullSettled)
        stop(
          new AppError(
            502,
            'pull_stage_failed',
            `CT berhenti menyimpan data sementara${firstLine(r.stderr) ? ` (${firstLine(r.stderr)})` : ''}. Periksa ruang disk di /var/tmp pada CT, lalu coba lagi.`,
          ),
        );
    },
    () => {},
  );
  const [fin, wr, gErr] = await Promise.all([
    pull.finished.then(
      (r) => ({ r }),
      (e: unknown) => ({ e: e as Error }),
    ),
    w.done.then(
      (r) => ({ r }),
      (e: unknown) => ({ e: e as Error }),
    ),
    guardOutcome,
  ]);
  if (gErr) throw gErr;
  if ('e' in fin) throw fin.e;
  if ('e' in wr) throw wr.e;
  if (wr.r.code !== 0)
    throw new AppError(
      502,
      'pull_stage_failed',
      `CT tidak bisa menyimpan data sementara${firstLine(wr.r.stderr) ? ` (${firstLine(wr.r.stderr)})` : ''}. Periksa ruang disk di ${STAGE_DIR.slice(0, STAGE_DIR.lastIndexOf('/'))} pada CT, lalu coba lagi.`,
    );
  // Verifikasi di sisi CT: ukuran sama dengan yang dikirim AWS, dan gzip utuh.
  const stat = await execRemote(a.client, ['stat', '-c', '%s', '--', a.path], {
    ...opts,
    timeoutMs: 30_000,
  });
  if (stat.code !== 0 || Number(stat.stdout.trim()) !== fin.r.bytes)
    throw new AppError(
      502,
      'pull_stage_failed',
      'Data yang tersimpan di CT tidak sama ukurannya dengan yang dikirim AWS. Coba lagi; bila berulang, periksa ruang disk dan koneksi CT.',
    );
  const gz = await execRemote(a.client, ['gzip', '-t', '--', a.path], {
    ...opts,
    timeoutMs: 15 * 60_000,
  });
  if (gz.code !== 0)
    throw new AppError(
      502,
      'aws_data_corrupt',
      'Data dari AWS rusak (gzip tidak utuh). Coba lagi; bila berulang, periksa dump atau arsip di server AWS.',
    );
  return fin.r;
}

/** Hitung berkas di arsip per path yang diminta, tanpa menampung daftar penuh (arsip bisa berisi jutaan entri). */
async function listArchive(
  vm: VmRow,
  client: SshClient,
  archive: string,
  paths: string[],
): Promise<{ present: string[]; matched: number; outside: number }> {
  const present = new Set<string>();
  let matched = 0;
  let outside = 0;
  let rest = '';
  const onLine = (line: string) => {
    if (!line) return;
    const name = line.replace(/\/$/, '');
    const hit = paths.find((p) => name === p || name.startsWith(`${p}/`));
    if (hit) {
      present.add(hit);
      matched += 1;
    } else outside += 1;
  };
  const r = await execRemote(client, ['tar', '-tzf', archive], {
    ...privOpts(vm),
    timeoutMs: 60 * 60_000,
    onStdout: (c) => {
      const parts = (rest + c.toString('utf8')).split('\n');
      rest = parts.pop() ?? '';
      parts.forEach(onLine);
    },
  });
  onLine(rest);
  if (r.code !== 0)
    throw new AppError(
      502,
      'aws_data_corrupt',
      'Arsip berkas dari AWS tidak bisa dibaca (rusak?). Coba lagi; bila berulang, periksa folder situs di server AWS.',
    );
  return { present: paths.filter((p) => present.has(p)), matched, outside };
}

/** Ekstrak ke folder situs sebagai pengguna web: hak tulisnya tidak melebihi hak aplikasi itu sendiri. */
async function extractFiles(
  vm: VmRow,
  client: SshClient,
  src: Source,
  archive: string,
  paths: string[],
): Promise<void> {
  // Arsip ada di folder 0700 milik root, jadi dibaca root (cat) dan dialirkan ke tar yang berjalan sebagai pengguna web.
  // Semua nilai dinamis dikirim sebagai parameter posisi, bukan disisipkan ke string skrip.
  const r = await execRemote(
    client,
    sh(
      'a="$1"; d="$2"; shift 2; cat -- "$a" | runuser -u ' +
        WEB_USER +
        ' -- tar -xzf - -C "$d" --no-same-owner --no-overwrite-dir -- "$@"',
      archive,
      src.rootPath,
      ...paths,
    ),
    { ...privOpts(vm), timeoutMs: 60 * 60_000 },
  );
  if (r.code !== 0)
    throw new AppError(
      502,
      'pull_extract_failed',
      `Berkas dari AWS tidak bisa ditulis ke folder situs di CT${firstLine(r.stderr) ? ` (${firstLine(r.stderr, 160)})` : ''}. Biasanya ada berkas yang dimiliki user lain (bukan ${WEB_USER}). Perbaiki kepemilikannya di CT (chown -R ${WEB_USER}:${WEB_USER} <folder>), lalu coba lagi. Database belum diubah.`,
    );
}

async function backupHomeDb(
  vm: VmRow,
  client: SshClient,
  driver: MysqlDriver,
  database: string,
): Promise<string> {
  const opts = privOpts(vm);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const path = `${BACKUP_DIR}/${database}-sebelum-tarik-${stamp}.sql.gz`;
  await execRemote(client, ['mkdir', '-p', '-m', '700', '--', BACKUP_DIR], opts);
  const { stream, done } = await driver.exportSql(database);
  const gzip = createGzip();
  stream.on('error', (e) => gzip.destroy(e));
  stream.pipe(gzip);
  const writer = await spawnRemote(client, sh(WRITE_FILE, path), {
    ...opts,
    stdin: gzip,
    timeoutMs: STREAM_TIMEOUT_MS,
  });
  const [dumpErr, w] = await Promise.all([
    done.then(
      () => null,
      (e: unknown) => e as Error,
    ),
    writer.done,
  ]);
  if (dumpErr) throw dumpErr;
  const gz = await execRemote(client, ['gzip', '-t', '--', path], {
    ...opts,
    timeoutMs: 15 * 60_000,
  });
  if (w.code !== 0 || gz.code !== 0)
    throw new AppError(
      502,
      'pull_backup_failed',
      `Cadangan database di CT gagal dibuat${firstLine(w.stderr) ? ` (${firstLine(w.stderr)})` : ''}, jadi penarikan dihentikan dan database tidak diubah. Periksa ruang disk di ${BACKUP_DIR} pada CT, lalu coba lagi.`,
    );
  return path;
}

async function importFromFile(
  vm: VmRow,
  client: SshClient,
  driver: MysqlDriver,
  database: string,
  file: string,
): Promise<void> {
  const { channel, done } = await spawnRemote(client, ['gunzip', '-c', '--', file], {
    ...privOpts(vm),
    onStdout: () => {},
    timeoutMs: STREAM_TIMEOUT_MS,
  });
  channel.removeAllListeners('data');
  const unzip = done.then(
    (r) => (r.code === 0 ? null : new Error('gunzip gagal')),
    (e: unknown) => e as Error,
  );
  const imp = driver.importSql(database, channel as unknown as Readable).then(
    () => null,
    (e: unknown) => e as Error,
  );
  const [uErr, iErr] = await Promise.all([unzip, imp]);
  if (iErr) throw iErr;
  if (uErr) throw uErr;
}

const dfAvail = async (vm: VmRow, client: SshClient, dir: string): Promise<number | null> => {
  const r = await execRemote(client, ['df', '-Pk', '--', dir], {
    ...privOpts(vm),
    timeoutMs: 20_000,
  }).catch(() => null);
  if (!r || r.code !== 0) return null;
  const kb = Number(r.stdout.trim().split('\n').at(-1)?.split(/\s+/)[3]);
  return Number.isFinite(kb) ? kb * 1024 : null;
};

/**
 * Tarik data situs dari AWS ke CT (berjalan sebagai job latar belakang). AWS adalah sumber kebenaran selama situs
 * itu melayani pengunjung di sana, jadi database di CT DITIMPA (setelah dicadangkan) dan berkas yang ditarik
 * menimpa berkas bernama sama. Urutan sengaja memisahkan "mengambil" dari "menerapkan": semua data diterima dan
 * diverifikasi dulu ke berkas sementara di CT; baru setelah itu CT diubah.
 */
export async function runPull(
  ctx: Ctx,
  vm: VmRow,
  req: PullRequest,
  log: (text: string) => void,
): Promise<void> {
  const { src } = req;
  const awsName = siteNameOf(src.domain);
  if (req.homeDb && !DB_NAME_RE.test(req.homeDb))
    throw new AppError(400, 'pull_db', 'Nama database di CT tidak valid.');
  const paths = validatePullPaths(req.paths);
  if (!req.homeDb && paths.length === 0)
    throw new AppError(
      400,
      'pull_empty',
      'Tidak ada yang dipilih untuk ditarik. Pilih database dan/atau folder berkas, lalu coba lagi.',
    );

  let aws: SshClient | null = null;
  let job: string | null = null;
  const stage = randomBytes(8).toString('hex');
  const dbFile = `${STAGE_DIR}/${stage}.db.sql.gz`;
  const filesFile = `${STAGE_DIR}/${stage}.files.tar.gz`;
  let stagedAny = false;

  try {
    // 1. Periksa AWS: situs harus ada dan benar-benar sedang melayani pengunjung di sana.
    log('[1/7] Memeriksa situs di AWS...\n');
    aws = await openAws(ctx);
    const status = await runAws(aws, 'status');
    const site = awsSiteInfo(status, awsName);
    if (!site.exists) throw awsFailure('SITUS_TIDAK_ADA');
    if (!site.active)
      throw new AppError(
        409,
        'aws_pull_inactive',
        'Situs ini tidak sedang melayani pengunjung di AWS (DNS masih ke rumah, atau sudah dikembalikan), jadi data di CT adalah yang terbaru dan tidak ditimpa. Bila Anda memang ingin mengambil data AWS, unduh dump dari panel AWS dan impor manual.',
      );
    const info = await needTarik(
      runAws(aws, 'tarik-info', {
        timeoutMs: 120_000,
        stdin: JSON.stringify({ situs: awsName, paths, since: req.sinceMs }),
      }),
    );
    const s = (info.situs ?? {}) as Record<string, unknown>;
    const awsDb = s.db && typeof s.db === 'object' ? (s.db as Record<string, unknown>) : null;
    if (req.homeDb && !awsDb) throw awsFailure('DB_TIDAK_ADA');
    const awsBytes =
      (req.homeDb ? num(awsDb?.bytes) : 0) +
      (Array.isArray(s.paths)
        ? (s.paths as Record<string, unknown>[]).reduce((n, p) => n + num(p?.bytes), 0)
        : 0);
    log(
      `      Situs aktif di AWS. Perkiraan data: ${fmtBytes(awsBytes)}${s.frozen === true ? ' (sudah dibekukan)' : ''}.\n`,
    );

    // 2. Periksa CT (hanya baca): database ada, ruang cukup.
    log('[2/7] Memeriksa CT...\n');
    await withVm(ctx, vm, async (lease) => {
      const driver = new MysqlDriver(lease.client, privOpts(vm));
      if (req.homeDb) {
        const dInfo = await driver.info();
        if (!dInfo.managed)
          throw new AppError(
            409,
            'engine_unavailable',
            dInfo.problem ?? 'Database di CT belum bisa dikelola panel.',
          );
        const dbs = await driver.listDatabases();
        if (!dbs.some((d) => d.name === req.homeDb))
          throw new AppError(
            404,
            'db_unknown',
            `Database "${req.homeDb}" tidak ada di CT. Buat dulu di menu Database, atau pilih database lain.`,
          );
      }
      const avail = await dfAvail(vm, lease.client, '/var/tmp');
      if (avail !== null && awsBytes > 0 && avail < awsBytes * 1.2)
        throw new AppError(
          507,
          'pull_disk_full',
          `Ruang kosong di CT (${fmtBytes(avail)}) tidak cukup untuk menampung data dari AWS (± ${fmtBytes(awsBytes)}). Kosongkan ruang di CT atau kurangi cakupan, lalu coba lagi.`,
        );
    });

    // 3. Mulai di AWS (membekukan situs bila diminta).
    log(
      `[3/7] Memulai penarikan di AWS${req.freeze ? ' dan membekukan situs (mode pemeliharaan)' : ''}...\n`,
    );
    const started = await needTarik(
      runAws(aws, 'tarik-mulai', {
        timeoutMs: 120_000,
        stdin: JSON.stringify({
          situs: awsName,
          bekukan: req.freeze,
          db: !!req.homeDb,
          paths,
          since: req.sinceMs,
        }),
      }),
    );
    job = String(started.job ?? '');
    const frozen = started.frozen === true;
    if (req.freeze && !frozen)
      log(
        '      Peringatan: AWS tidak melaporkan situs terbekukan; data baru mungkin masih masuk.\n',
      );
    if (frozen) log('      Situs di AWS dibekukan: pengunjung melihat halaman pemeliharaan.\n');

    // 4-5. Terima data ke berkas sementara di CT dan verifikasi. Belum ada yang diubah di CT.
    const awsClient = aws;
    const jobId = job;
    await withVm(ctx, vm, async (lease) => {
      await execRemote(lease.client, ['mkdir', '-p', '-m', '700', '--', STAGE_DIR], privOpts(vm));
      await execRemote(lease.client, ['chmod', '700', '--', STAGE_DIR], privOpts(vm));
      stagedAny = true;
      if (req.homeDb) {
        log('[4/7] Menerima dump database dari AWS...\n');
        const r = await receiveToCt({
          vm,
          client: lease.client,
          aws: awsClient,
          cmd: 'tarik-db',
          job: jobId,
          path: dbFile,
          guard: true,
        });
        log(`      Diterima ${fmtBytes(r.bytes)} (checksum cocok, dump tampak wajar).\n`);
      } else log('[4/7] Database tidak ditarik.\n');
      if (paths.length > 0) {
        log(`[5/7] Menerima berkas dari AWS (${paths.join(', ')})...\n`);
        const r = await receiveToCt({
          vm,
          client: lease.client,
          aws: awsClient,
          cmd: 'tarik-berkas',
          job: jobId,
          path: filesFile,
          guard: false,
        });
        log(`      Diterima ${fmtBytes(r.bytes)} (checksum cocok).\n`);
      } else log('[5/7] Berkas tidak ditarik.\n');
    });

    // 6-7. Terapkan ke CT. Mulai di sini data CT berubah.
    ctx.audit.record({
      userId: req.actor.userId,
      vmId: vm.id,
      ip: req.actor.ip,
      action: 'awscopy.pull-apply',
      target: src.domain,
      result: 'ok',
      meta: { database: req.homeDb, paths: paths.length, frozen, since: req.sinceMs },
    });
    await withVm(ctx, vm, async (lease) => {
      const driver = new MysqlDriver(lease.client, privOpts(vm));
      let backup: string | null = null;
      if (req.homeDb) {
        log(`[6/7] Mencadangkan database "${req.homeDb}" di CT sebelum ditimpa...\n`);
        backup = await backupHomeDb(vm, lease.client, driver, req.homeDb);
        log(`      Cadangan: ${backup} (di CT; hapus manual bila sudah yakin).\n`);
      } else log('[6/7] Tidak ada database yang ditimpa, cadangan dilewati.\n');

      log('[7/7] Menerapkan data dari AWS ke CT...\n');
      if (paths.length > 0) {
        const list = await listArchive(vm, lease.client, filesFile, paths);
        if (list.present.length === 0) {
          log('      Tidak ada berkas baru di AWS untuk folder yang dipilih; berkas dilewati.\n');
        } else {
          if (list.outside > 0)
            log(
              `      Peringatan: ${list.outside} entri di arsip berada di luar folder yang dipilih dan diabaikan.\n`,
            );
          await extractFiles(vm, lease.client, src, filesFile, list.present);
          log(`      ${list.matched} entri berkas diterapkan ke ${src.rootPath}.\n`);
        }
      }
      if (req.homeDb) {
        try {
          await importFromFile(vm, lease.client, driver, req.homeDb, dbFile);
          log(`      Database "${req.homeDb}" di CT sekarang berisi data dari AWS.\n`);
        } catch (e) {
          log(
            `\nImpor database gagal: ${e instanceof AppError ? e.message : 'server database menolak dump'}.\nMengembalikan database "${req.homeDb}" dari cadangan...\n`,
          );
          try {
            await importFromFile(vm, lease.client, driver, req.homeDb, backup!);
            log(
              '      Database di CT sudah dikembalikan ke keadaan sebelum penarikan (tabel baru dari dump yang gagal bisa tersisa).\n',
            );
          } catch {
            log(
              `      PENTING: pengembalian otomatis juga gagal. Pulihkan manual dari ${backup} (gunzip -c <berkas> | mariadb ${req.homeDb}).\n`,
            );
          }
          throw e instanceof AppError
            ? e
            : new AppError(
                422,
                'aws_pull_import_failed',
                'Database di CT menolak dump dari AWS. Database sudah dikembalikan dari cadangan; situs di AWS dibuka kembali. Periksa perbedaan versi MySQL/MariaDB, lalu coba lagi atau impor manual.',
              );
        }
      }
    });

    // Selesai di sisi CT: beri tahu AWS (pembekuan tetap sampai DNS dialihkan).
    await runAws(aws, 'tarik-selesai', { job }).then(
      () => {
        job = null;
      },
      () => {
        log(
          '\nPeringatan: data sudah ditarik, tetapi AWS tidak menjawab saat ditutup. Situs di AWS mungkin masih dibekukan; periksa di panel AWS.\n',
        );
        job = null; // data sudah diterapkan: jangan dibatalkan (membuka pembekuan) setelah ini
      },
    );
    log(
      `\nSelesai. Data dari AWS sudah ada di CT.\nLangkah berikutnya:\n  1. Cek situs di CT (mis. curl -I -H "Host: ${src.domain}" http://<IP-CT>/).\n  2. Alihkan DNS ke rumah lewat tombol "Kembalikan ke rumah" di panel AWS.\n${frozen ? 'Situs di AWS tetap dalam mode pemeliharaan sampai itu dilakukan.\n' : 'Situs di AWS TIDAK dibekukan: data yang masuk ke AWS dari sekarang tidak ikut ke rumah.\n'}`,
    );
  } catch (e) {
    if (job && aws) {
      // Penarikan gagal: buka kembali situs di AWS (DNS masih ke AWS) dan bersihkan job.
      await runAws(aws, 'tarik-batal', { job }).catch(() => {});
      log('\nPenarikan dibatalkan. Situs di AWS kembali melayani pengunjung seperti semula.\n');
    }
    throw e;
  } finally {
    if (stagedAny) {
      // Hapus berkas sementara yang dibuat panel sendiri (nama acak buatan panel, bukan dari AWS).
      await withVm(ctx, vm, (lease) =>
        execRemote(lease.client, ['rm', '-f', '--', dbFile, filesFile], {
          ...privOpts(vm),
          timeoutMs: 60_000,
        }),
      ).catch(() => {});
    }
    aws?.end();
  }
}
