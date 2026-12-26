import { rateLimit } from '../../ratelimit.js';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actor, requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import { assertVmAccess, type VmRow } from '../../rbac/index.js';
import { execRemote } from '../../ssh/exec.js';
import { inDir } from '../../ssh/shell.js';
import type { Lease } from '../../ssh/pool.js';
import { privOpts, sshTargetFor, withVm } from '../vms/service.js';
import { toPublicJob } from '../jobs/service.js';
import { runSteps, type Step } from '../software/install.js';
import { UNZIP_ENV, unzipVerdict } from '../software/unzip.js';
import { DOWNLOAD_SCRIPT, normalizeDownloadUrl } from '../sites/download.js';
import {
  archiveKind,
  archiveStem,
  assertNotProtected,
  baseName,
  copyName,
  dirName,
  entryName,
  inlineImageType,
  isInside,
  joinRemote,
  remotePath,
  TRASH_ROOT,
} from './paths.js';
import { modeString, Sftp, sftpError, typeOfMode } from './sftp.js';
import * as trash from './trash.js';

const MAX_EDIT_BYTES = 1024 * 1024;
const MAX_LIST = 5000;
const ARCHIVE_TIMEOUT_MS = 10 * 60 * 1000;

/** Meta audit disimpan sebagai JSON; yang rusak dianggap kosong. */
function parseMeta(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const vmParams = z.object({ vmId: z.string().uuid() });
const pathQuery = z.object({ path: remotePath });
const modeSchema = z
  .string()
  .regex(/^[0-7]{3,4}$/, 'Izin harus berupa angka oktal 3-4 digit, contoh 755 atau 0644.');
const accountName = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/, 'Nama user/grup tidak valid.');

export function fileRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { audit } = ctx;
  const maxBytes = ctx.env.MAX_FILE_UPLOAD_MB * 1024 * 1024;

  // Upload dikirim sebagai body mentah (stream), bukan multipart, agar tidak ditampung di memori.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) =>
    done(null, payload),
  );

  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(ctx.db, user, vmId, 'files'), userId: user.id };
  };

  const rec = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    action: string,
    target: string,
    meta?: Record<string, unknown>,
  ) =>
    audit.record({
      userId,
      vmId: vm.id,
      ip: req.ip,
      action: `files.${action}`,
      target,
      result: 'ok',
      meta,
    });

  /** Jalankan operasi SFTP dengan koneksi bersama. */
  const withSftp = <T>(vm: VmRow, fn: (s: Sftp, lease: Lease) => Promise<T>): Promise<T> =>
    withVm(ctx, vm, async (lease) => fn(new Sftp(await lease.sftp()), lease));

  /** Penjalan perintah untuk modul sampah: kode keluar dikembalikan apa adanya. */
  const runner =
    (vm: VmRow, lease: Lease): trash.Run =>
    (argv, o) =>
      execRemote(lease.client, argv, {
        ...privOpts(vm),
        timeoutMs: o?.timeoutMs ?? 60_000,
        stdin: o?.stdin,
      });

  const runOk = async (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    timeoutMs = 60_000,
    extra: Pick<Step, 'env' | 'judge'> = {},
  ) => {
    const r = await execRemote(lease.client, argv, {
      ...privOpts(vm),
      env: extra.env,
      timeoutMs,
    });
    if (r.code !== 0) {
      const verdict = extra.judge?.(r.code, `${r.stdout}\n${r.stderr}`) ?? null;
      if (verdict && 'warn' in verdict) return r;
      if (verdict) throw new AppError(422, 'command_failed', verdict.fail);
      const detail = r.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300);
      const missing =
        r.code === 127
          ? ` Perintah "${argv[0]}" belum terpasang di VM; pasang lewat menu Aplikasi (Alat dasar).`
          : '';
      throw new AppError(
        422,
        'command_failed',
        `VM menolak perintah (${argv[0]}): ${detail || 'tanpa pesan'}.${missing}`,
      );
    }
    return r;
  };

  app.get('/api/vms/:vmId/files/list', { onRequest: requireActive }, async (req) => {
    const { vm } = access(req);
    const { path } = pathQuery.parse(req.query);
    return withSftp(vm, async (s) => {
      const st = await s.stat(path);
      if (typeOfMode(st.mode) !== 'dir')
        throw new AppError(400, 'not_a_directory', `"${path}" bukan folder.`);
      const list = await s.readdir(path);
      const items = await Promise.all(
        list.slice(0, MAX_LIST).map(async (e) => {
          let type = typeOfMode(e.attrs.mode);
          let linkTarget: 'dir' | 'file' | undefined;
          if (type === 'link') {
            try {
              linkTarget =
                typeOfMode((await s.stat(`${path === '/' ? '' : path}/${e.filename}`)).mode) ===
                'dir'
                  ? 'dir'
                  : 'file';
            } catch {
              linkTarget = undefined; // symlink putus
            }
          }
          if (type === 'link' && linkTarget === 'dir') type = 'dir';
          return {
            name: e.filename,
            type,
            isLink: typeOfMode(e.attrs.mode) === 'link',
            size: e.attrs.size,
            mode: modeString(e.attrs.mode),
            mtime: e.attrs.mtime * 1000,
            uid: e.attrs.uid,
            gid: e.attrs.gid,
          };
        }),
      );
      items.sort(
        (a, b) =>
          Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name),
      );
      return {
        path,
        truncated: list.length > MAX_LIST,
        maxUploadBytes: maxBytes,
        trashRetentionDays: ctx.env.TRASH_RETENTION_DAYS,
        items,
      };
    });
  });

  app.get('/api/vms/:vmId/files/content', { onRequest: requireActive }, async (req) => {
    const { vm } = access(req);
    const { path } = pathQuery.parse(req.query);
    return withSftp(vm, async (s) => {
      const st = await s.stat(path);
      if (typeOfMode(st.mode) !== 'file')
        throw new AppError(400, 'not_a_file', `"${path}" bukan file biasa.`);
      if (st.size > MAX_EDIT_BYTES) {
        throw new AppError(
          413,
          'too_large',
          `File ${Math.round(st.size / 1024)} KB terlalu besar untuk diedit di browser (maksimal ${MAX_EDIT_BYTES / 1024} KB). Unduh file ini, atau edit lewat terminal.`,
        );
      }
      const chunks: Buffer[] = [];
      for await (const c of s.raw.createReadStream(path) as Readable) chunks.push(c as Buffer);
      const buf = Buffer.concat(chunks);
      if (buf.subarray(0, 8192).includes(0)) {
        throw new AppError(
          415,
          'binary_file',
          'File ini berisi data biner, bukan teks, jadi tidak bisa diedit di browser. Unduh file untuk melihat isinya.',
        );
      }
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        throw new AppError(
          415,
          'not_utf8',
          'File ini bukan teks UTF-8, jadi tidak bisa diedit di browser tanpa merusak isinya. Unduh atau edit lewat terminal.',
        );
      }
      return { path, content, size: st.size, mode: modeString(st.mode) };
    });
  });

  app.put(
    '/api/vms/:vmId/files/content',
    { onRequest: requireActive, bodyLimit: MAX_EDIT_BYTES + 4096 },
    async (req) => {
      const { vm, userId } = access(req);
      const body = z
        .object({ path: remotePath, content: z.string(), create: z.boolean().default(false) })
        .parse(req.body);
      const bytes = Buffer.from(body.content, 'utf8');
      if (bytes.length > MAX_EDIT_BYTES)
        throw new AppError(
          413,
          'too_large',
          'Isi file melebihi batas editor (1 MB). Gunakan upload untuk file besar.',
        );
      await withSftp(vm, async (s) => {
        const exists = await s.exists(body.path);
        if (!exists && !body.create)
          throw new AppError(
            404,
            'no_such_file',
            `"${body.path}" tidak ditemukan. Muat ulang daftar file.`,
          );
        const prior = exists ? await s.stat(body.path) : null;
        if (prior && typeOfMode(prior.mode) !== 'file')
          throw new AppError(400, 'not_a_file', `"${body.path}" bukan file biasa.`);
        // Tulis di tempat agar pemilik tetap sama. ssh2 selalu menerapkan mode (default 0666)
        // lewat fchmod, jadi izin lama dipulihkan eksplisit setelah menulis.
        await new Promise<void>((resolve, reject) => {
          const w = s.raw.createWriteStream(body.path, {
            flags: 'w',
            mode: prior ? prior.mode & 0o7777 : 0o644,
          });
          w.on('error', (e: Error) => reject(sftpError(e, body.path)));
          w.on('close', () => resolve());
          w.end(bytes);
        });
      });
      rec(req, vm, userId, 'edit', body.path, { bytes: bytes.length, created: body.create });
      return { ok: true, size: bytes.length };
    },
  );

  app.get(
    '/api/vms/:vmId/files/download',
    { config: rateLimit(60), onRequest: requireActive },
    async (req, reply) => {
      const { vm, userId } = access(req);
      const { path } = pathQuery.parse(req.query);
      const { vmId } = vmParams.parse(req.params);
      const lease = await ctx.pool.acquire(vmId, sshTargetFor(ctx, vm));
      try {
        const s = new Sftp(await lease.sftp());
        const st = await s.stat(path);
        if (typeOfMode(st.mode) === 'dir')
          throw new AppError(
            400,
            'is_directory',
            'Folder tidak bisa diunduh langsung. Kompres dulu lewat menu Arsip, lalu unduh file arsipnya.',
          );
        const stream = s.raw.createReadStream(path);
        const name = baseName(path);
        // Pratinjau gambar: hanya jenis gambar aman (tanpa SVG/HTML) dan ukuran wajar; selain itu selalu unduh.
        const imageType =
          (req.query as { inline?: string }).inline === '1' && st.size <= 20 * 1024 * 1024
            ? inlineImageType(name)
            : null;
        reply
          .header('Content-Type', imageType ?? 'application/octet-stream')
          .header('Content-Length', st.size)
          .header(
            'Content-Disposition',
            `${imageType ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          )
          .header('X-Content-Type-Options', 'nosniff');
        rec(req, vm, userId, 'download', path, { bytes: st.size });
        stream.on('error', () => reply.raw.destroy());
        reply.raw.on('close', () => {
          stream.destroy();
          lease.release();
        });
        return reply.send(stream);
      } catch (e) {
        lease.release();
        throw e;
      }
    },
  );

  app.put(
    '/api/vms/:vmId/files/upload',
    { config: rateLimit(120), onRequest: requireActive, bodyLimit: maxBytes },
    async (req) => {
      const { vm, userId } = access(req);
      const q = z
        .object({ path: remotePath, overwrite: z.enum(['true', 'false']).default('false') })
        .parse(req.query);
      const declared = Number(req.headers['content-length'] ?? NaN);
      if (!Number.isFinite(declared))
        throw new AppError(
          411,
          'length_required',
          'Ukuran file tidak diketahui. Unggah lewat halaman File Manager.',
        );
      if (declared > maxBytes)
        throw new AppError(
          413,
          'too_large',
          `File melebihi batas upload ${ctx.env.MAX_FILE_UPLOAD_MB} MB. Pecah file, atau unggah lewat SFTP/terminal.`,
        );
      const body = req.body as Readable;
      const name = entryName.parse(baseName(q.path));
      const dir = dirName(q.path);
      const overwrite = q.overwrite === 'true';

      const size = await withSftp(vm, async (s) => {
        if (typeOfMode((await s.stat(dir)).mode) !== 'dir')
          throw new AppError(400, 'not_a_directory', `"${dir}" bukan folder tujuan yang valid.`);
        const prior = (await s.exists(q.path)) ? await s.stat(q.path) : null;
        if (prior && !overwrite)
          throw new AppError(
            409,
            'exists',
            `"${name}" sudah ada di folder ini. Ganti nama file atau pilih timpa.`,
          );
        if (prior && typeOfMode(prior.mode) === 'dir')
          throw new AppError(
            409,
            'is_directory',
            `"${name}" adalah folder, tidak bisa ditimpa file.`,
          );

        const tmp = `${dir === '/' ? '' : dir}/.${name}.panel-${randomBytes(6).toString('hex')}`;
        let received = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            received += chunk.length;
            if (received > maxBytes)
              return cb(
                new AppError(
                  413,
                  'too_large',
                  `File melebihi batas upload ${ctx.env.MAX_FILE_UPLOAD_MB} MB.`,
                ),
              );
            cb(null, chunk);
          },
        });
        try {
          await pipeline(
            body,
            limiter,
            s.raw.createWriteStream(tmp, {
              flags: 'wx',
              mode: prior ? prior.mode & 0o7777 : 0o644,
            }),
          );
          if (prior) await s.unlink(q.path);
          await s.rename(tmp, q.path);
          if (prior) {
            await s.chmod(q.path, prior.mode & 0o7777).catch(() => {});
            await s.chown(q.path, prior.uid, prior.gid).catch(() => {});
          }
        } catch (e) {
          await s.unlink(tmp).catch(() => {});
          throw e instanceof AppError ? e : sftpError(e, q.path);
        }
        return received;
      });
      rec(req, vm, userId, 'upload', q.path, { bytes: size, overwrite });
      return { ok: true, size };
    },
  );

  app.post('/api/vms/:vmId/files/mkdir', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const { path } = pathQuery.parse(req.body);
    await withSftp(vm, async (s) => {
      if (await s.exists(path))
        throw new AppError(409, 'exists', `"${baseName(path)}" sudah ada. Pilih nama lain.`);
      await s.mkdir(path);
    });
    rec(req, vm, userId, 'mkdir', path);
    return { ok: true };
  });

  app.post('/api/vms/:vmId/files/rename', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const { from, to } = z.object({ from: remotePath, to: remotePath }).parse(req.body);
    assertNotProtected(from);
    await withSftp(vm, async (s) => {
      if (await s.exists(to))
        throw new AppError(
          409,
          'exists',
          `"${baseName(to)}" sudah ada di tujuan. Pilih nama lain.`,
        );
      await s.rename(from, to);
    });
    rec(req, vm, userId, 'rename', from, { to });
    return { ok: true };
  });

  // Hapus: bawaannya memindah ke Tempat Sampah di VM (bisa dipulihkan). `permanent` menghapus selamanya;
  // item yang sudah berada di dalam sampah juga langsung dihapus permanen (tidak ada sampah di dalam sampah).
  const deleteBody = z.object({ path: remotePath, permanent: z.boolean().default(false) });
  const retentionDays = ctx.env.TRASH_RETENTION_DAYS;

  app.post('/api/vms/:vmId/files/delete', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const { path, permanent } = deleteBody.parse(req.body);
    assertNotProtected(path);

    if (!permanent && !isInside(TRASH_ROOT, path)) {
      const by = actor(req).role === 'admin' ? 'admin' : 'client';
      const { moved, purged } = await withVm(ctx, vm, async (lease) => {
        const run = runner(vm, lease);
        const moved = await trash.moveToTrash(run, {
          path,
          by,
          now: Date.now(),
          maxCrossDeviceBytes: ctx.env.TRASH_MAX_CROSS_DEVICE_MB * 1024 * 1024,
        });
        return { moved, purged: await trash.purgeExpired(run, retentionDays) };
      });
      rec(req, vm, userId, 'trash', path, { kind: moved.kind, id: moved.id, size: moved.size });
      if (purged.length) rec(req, vm, userId, 'trash-purge', 'otomatis', { count: purged.length });
      return { ok: true, trashed: true, id: moved.id };
    }

    const kind = await withVm(ctx, vm, async (lease) => {
      const s = new Sftp(await lease.sftp());
      const st = await s.lstat(path);
      if (typeOfMode(st.mode) === 'dir') {
        await runOk(vm, lease, ['rm', '-rf', '--', path], 5 * 60_000);
        return 'dir';
      }
      await s.unlink(path);
      return 'file';
    });
    rec(req, vm, userId, 'delete', path, { kind, permanent: true });
    return { ok: true, trashed: false };
  });

  app.get('/api/vms/:vmId/files/trash', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const { items, purged } = await withVm(ctx, vm, async (lease) => {
      const run = runner(vm, lease);
      const purged = await trash.purgeExpired(run, retentionDays);
      return { items: await trash.listTrash(run), purged };
    });
    if (purged.length) rec(req, vm, userId, 'trash-purge', 'otomatis', { count: purged.length });
    return {
      items: items.map((i) => ({ ...i, expiresAt: i.deletedAt + retentionDays * 86_400_000 })),
      retentionDays,
    };
  });

  app.post(
    '/api/vms/:vmId/files/trash/restore',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = z
        .object({ id: trash.trashId, onConflict: z.enum(['fail', 'rename']).default('fail') })
        .parse(req.body);
      const r = await withVm(ctx, vm, (lease) =>
        trash.restoreItem(runner(vm, lease), b.id, b.onConflict),
      );
      rec(req, vm, userId, 'trash-restore', r.path, { id: b.id, kind: r.kind, renamed: r.renamed });
      return { ok: true, path: r.path, renamed: r.renamed };
    },
  );

  app.post(
    '/api/vms/:vmId/files/trash/purge',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const { id } = z.object({ id: trash.trashId }).parse(req.body);
      const meta = await withVm(ctx, vm, (lease) => trash.purgeItem(runner(vm, lease), id));
      rec(req, vm, userId, 'trash-purge', meta?.originalPath ?? id, { id, kind: meta?.kind });
      return { ok: true };
    },
  );

  app.post(
    '/api/vms/:vmId/files/trash/empty',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const count = await withVm(ctx, vm, async (lease) => {
        const run = runner(vm, lease);
        const n = (await trash.listTrash(run)).length;
        await trash.emptyTrash(run);
        return n;
      });
      rec(req, vm, userId, 'trash-empty', TRASH_ROOT, { count });
      return { ok: true, count };
    },
  );

  app.post('/api/vms/:vmId/files/chmod', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const b = z
      .object({ path: remotePath, mode: modeSchema, recursive: z.boolean().default(false) })
      .parse(req.body);
    if (b.recursive) assertNotProtected(b.path);
    await withVm(ctx, vm, async (lease) => {
      if (b.recursive) await runOk(vm, lease, ['chmod', '-R', b.mode, '--', b.path], 5 * 60_000);
      else await new Sftp(await lease.sftp()).chmod(b.path, parseInt(b.mode, 8));
    });
    rec(req, vm, userId, 'chmod', b.path, { mode: b.mode, recursive: b.recursive });
    return { ok: true };
  });

  app.post('/api/vms/:vmId/files/chown', { onRequest: requireActive }, async (req) => {
    const { vm, userId } = access(req);
    const b = z
      .object({
        path: remotePath,
        owner: accountName,
        group: accountName.optional(),
        recursive: z.boolean().default(false),
      })
      .parse(req.body);
    if (b.recursive) assertNotProtected(b.path);
    await withVm(ctx, vm, (lease) =>
      runOk(
        vm,
        lease,
        [
          'chown',
          ...(b.recursive ? ['-R'] : []),
          b.group ? `${b.owner}:${b.group}` : b.owner,
          '--',
          b.path,
        ],
        5 * 60_000,
      ),
    );
    rec(req, vm, userId, 'chown', b.path, {
      owner: b.owner,
      group: b.group,
      recursive: b.recursive,
    });
    return { ok: true };
  });

  app.post(
    '/api/vms/:vmId/files/archive',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = z
        .object({ paths: z.array(remotePath).min(1).max(200), dest: remotePath })
        .parse(req.body);
      const parent = dirName(b.paths[0]!);
      if (b.paths.some((p) => dirName(p) !== parent))
        throw new AppError(
          400,
          'mixed_parents',
          'Semua item yang diarsipkan harus berada di folder yang sama.',
        );
      const names = b.paths.map((p) => entryName.parse(baseName(p)));
      const isZip = b.dest.endsWith('.zip');
      if (!isZip && !b.dest.endsWith('.tar.gz') && !b.dest.endsWith('.tgz'))
        throw new AppError(
          400,
          'bad_archive_name',
          'Nama arsip harus berakhiran .zip, .tar.gz, atau .tgz.',
        );
      await withVm(ctx, vm, async (lease) => {
        if (await new Sftp(await lease.sftp()).exists(b.dest))
          throw new AppError(
            409,
            'exists',
            `"${baseName(b.dest)}" sudah ada. Pilih nama arsip lain.`,
          );
        const cmd = isZip
          ? ['zip', '-r', '-q', b.dest, '--', ...names]
          : ['tar', '-czf', b.dest, '-C', parent, '--', ...names];
        const r = await execRemote(lease.client, isZip ? inDir(parent, cmd) : cmd, {
          ...privOpts(vm),
          timeoutMs: ARCHIVE_TIMEOUT_MS,
        });
        if (r.code !== 0) {
          const missing =
            r.code === 127
              ? ` Perintah "${cmd[0]}" belum terpasang di VM; pasang lewat menu Aplikasi (Alat dasar).`
              : '';
          throw new AppError(
            422,
            'archive_failed',
            `Pembuatan arsip gagal: ${r.stderr.trim().slice(0, 200) || 'tanpa pesan'}.${missing}`,
          );
        }
      });
      rec(req, vm, userId, 'archive', b.dest, { items: names.length });
      return { ok: true };
    },
  );

  /** Pemeriksaan lewat exec (bukan SFTP): `test` memakai argumen tetap dan kode keluarnya jelas. */
  const testPath = async (vm: VmRow, lease: Lease, flag: '-e' | '-d' | '-f', path: string) =>
    (await execRemote(lease.client, ['test', flag, path], privOpts(vm))).code === 0;

  app.post(
    '/api/vms/:vmId/files/extract',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = z
        .object({
          path: remotePath,
          destDir: remotePath,
          /** Ekstrak ke folder baru bernama sama dengan arsip (rekomendasi, mencegah isi berserakan). */
          intoFolder: z.boolean().default(false),
          /** false = lewati file yang sudah ada; true = timpa. */
          overwrite: z.boolean().default(false),
        })
        .parse(req.body);
      const kind = archiveKind(baseName(b.path));
      if (!kind)
        throw new AppError(
          400,
          'bad_archive',
          'Format arsip yang didukung: .zip, .tar, .tar.gz, .tgz, .tar.bz2, .tar.xz.',
        );
      let target = b.destDir;
      await withVm(ctx, vm, async (lease) => {
        if (!(await testPath(vm, lease, '-f', b.path)))
          throw new AppError(
            404,
            'no_such_file',
            `Arsip "${b.path}" tidak ditemukan. Muat ulang daftar file.`,
          );
        if (b.intoFolder) {
          const stem = entryName.parse(archiveStem(baseName(b.path)));
          let name = stem;
          for (let n = 2; await testPath(vm, lease, '-e', joinRemote(b.destDir, name)); n++) {
            if (n > 50)
              throw new AppError(
                409,
                'exists',
                'Terlalu banyak folder dengan nama serupa. Pilih folder tujuan lain.',
              );
            name = `${stem}-${n}`;
          }
          target = joinRemote(b.destDir, name);
        }
        await runOk(vm, lease, ['mkdir', '-p', '--', target]);
        const cmd =
          kind === 'zip'
            ? ['unzip', b.overwrite ? '-o' : '-n', '-q', b.path, '-d', target]
            : [
                'tar',
                '-xf',
                b.path,
                '-C',
                target,
                '--no-same-owner',
                ...(b.overwrite ? [] : ['--skip-old-files']),
              ];
        await runOk(
          vm,
          lease,
          cmd,
          ARCHIVE_TIMEOUT_MS,
          kind === 'zip' ? { env: UNZIP_ENV, judge: unzipVerdict } : {},
        );
      });
      rec(req, vm, userId, 'extract', b.path, { destDir: target, overwrite: b.overwrite });
      return { ok: true, destDir: target };
    },
  );

  /** Salin atau pindahkan (potong + tempel). Salinan yang bentrok diberi nama "... (salinan)". */
  app.post(
    '/api/vms/:vmId/files/paste',
    { config: rateLimit(30), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = z
        .object({
          items: z.array(remotePath).min(1).max(200),
          destDir: remotePath,
          mode: z.enum(['copy', 'move']),
          /**
           * Bila nama sudah ada di tujuan: `auto` (bawaan: salinan diberi nama baru, pindah ditolak), `rename`
           * (simpan keduanya, item baru diberi nama "(salinan)"), `skip` (lewati), `replace` (timpa; hanya file).
           */
          conflict: z.enum(['auto', 'rename', 'skip', 'replace']).default('auto'),
        })
        .parse(req.body);
      const results: { from: string; to: string }[] = [];
      let skipped = 0;
      await withVm(ctx, vm, async (lease) => {
        if (!(await testPath(vm, lease, '-d', b.destDir)))
          throw new AppError(
            404,
            'no_such_dir',
            `Folder tujuan "${b.destDir}" tidak ada. Pilih folder lain lalu tempel lagi.`,
          );
        for (const src of b.items) {
          assertNotProtected(src);
          const name = entryName.parse(baseName(src));
          const isDir = await testPath(vm, lease, '-d', src);
          if (!isDir && !(await testPath(vm, lease, '-e', src)))
            throw new AppError(
              404,
              'no_such_file',
              `"${name}" tidak ditemukan lagi (mungkin sudah dihapus atau dipindah). ${results.length} item sebelumnya sudah diproses. Muat ulang daftar file.`,
            );
          if (isDir && isInside(src, b.destDir))
            throw new AppError(
              400,
              'into_self',
              `Folder "${name}" tidak bisa ${b.mode === 'copy' ? 'disalin' : 'dipindah'} ke dalam dirinya sendiri. Pilih folder tujuan lain.`,
            );
          if (b.mode === 'move' && dirName(src) === b.destDir)
            throw new AppError(
              400,
              'same_dir',
              `"${name}" sudah berada di folder ini. Buka folder tujuan yang berbeda lalu tempel.`,
            );
          let targetName = name;
          let replacing = false;
          if (await testPath(vm, lease, '-e', joinRemote(b.destDir, name))) {
            const same = joinRemote(b.destDir, name) === src;
            if (b.conflict === 'skip') {
              skipped += 1;
              continue;
            }
            if (b.conflict === 'replace' && !same) {
              // Menimpa folder (atau folder dengan file) berisiko menghapus isinya tanpa sengaja: tidak dilayani.
              if (isDir || (await testPath(vm, lease, '-d', joinRemote(b.destDir, name))))
                throw new AppError(
                  409,
                  'replace_dir',
                  `"${name}" adalah folder, jadi tidak bisa ditimpa. Pilih Lewati atau Simpan keduanya. ${results.length} item sebelumnya sudah diproses.`,
                );
              replacing = true;
            } else if (b.mode === 'move' && b.conflict === 'auto')
              throw new AppError(
                409,
                'exists',
                `"${name}" sudah ada di folder tujuan. Ganti nama salah satunya, atau hapus yang lama dulu. ${results.length} item sebelumnya sudah dipindah.`,
              );
            if (!replacing) {
              let n = 1;
              do {
                targetName = copyName(name, n++, isDir);
                if (n > 100)
                  throw new AppError(
                    409,
                    'exists',
                    'Terlalu banyak salinan dengan nama serupa. Ganti nama dulu.',
                  );
              } while (await testPath(vm, lease, '-e', joinRemote(b.destDir, targetName)));
            }
          }
          const to = joinRemote(b.destDir, targetName);
          try {
            await runOk(
              vm,
              lease,
              b.mode === 'copy'
                ? ['cp', '-a', ...(replacing ? ['--remove-destination'] : []), '--', src, to]
                : ['mv', ...(replacing ? ['-f'] : []), '--', src, to],
              ARCHIVE_TIMEOUT_MS,
            );
          } catch (e) {
            if (e instanceof AppError && results.length > 0)
              throw new AppError(
                e.status,
                e.code,
                `${e.message} ${results.length} item sebelumnya sudah diproses.`,
              );
            throw e;
          }
          results.push({ from: src, to });
        }
      });
      rec(req, vm, userId, b.mode === 'copy' ? 'copy' : 'move', b.destDir, {
        count: results.length,
        skipped,
        conflict: b.conflict,
        names: results.slice(0, 5).map((r) => baseName(r.from)),
      });
      return { ok: true, items: results, skipped };
    },
  );

  /** Unduh file dari URL (Google Drive/Dropbox/https langsung) langsung ke VM; dikerjakan sebagai job. */
  app.post(
    '/api/vms/:vmId/files/upload-url',
    { config: rateLimit(5), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const b = z
        .object({
          url: z.string().trim().min(1).max(2000),
          dir: remotePath,
          filename: entryName,
          overwrite: z.boolean().default(false),
        })
        .parse(req.body);
      const target = normalizeDownloadUrl(b.url);
      const final = joinRemote(b.dir, b.filename);
      const maxDownload = ctx.env.MAX_URL_DEPLOY_MB * 1024 * 1024;
      await withVm(ctx, vm, async (lease) => {
        if (!(await testPath(vm, lease, '-d', b.dir)))
          throw new AppError(404, 'no_such_dir', `Folder tujuan "${b.dir}" tidak ada.`);
        if (!b.overwrite && (await testPath(vm, lease, '-e', final)))
          throw new AppError(
            409,
            'exists',
            `"${b.filename}" sudah ada di folder ini. Ganti nama file tujuan, atau centang timpa.`,
          );
      });
      const tmp = `${joinRemote(b.dir, `.${b.filename}`)}.panel-${randomBytes(6).toString('hex')}`;
      const job = ctx.jobs.start(
        {
          vmId: vm.id,
          userId,
          ip: req.ip,
          kind: 'download',
          title: `Unduh ${b.filename} ke ${b.dir}`,
          vmName: vm.name,
        },
        (log) =>
          withVm(ctx, vm, async (lease) => {
            log(
              `Mengunduh dari ${target.host} langsung ke VM (batas ${ctx.env.MAX_URL_DEPLOY_MB} MB).\n`,
            );
            try {
              await runSteps(
                lease.client,
                privOpts(vm),
                [
                  {
                    title: 'Unduh file ke VM',
                    argv: [
                      'bash',
                      '-c',
                      DOWNLOAD_SCRIPT,
                      'bash',
                      target.url,
                      tmp,
                      String(maxDownload),
                    ],
                    timeoutMs: 65 * 60_000,
                    hideCommand: true,
                  },
                  { title: `Simpan sebagai ${b.filename}`, argv: ['mv', '-f', '--', tmp, final] },
                ],
                log,
              );
            } finally {
              await execRemote(lease.client, ['rm', '-f', '--', tmp], privOpts(vm)).catch(() => {});
            }
          }),
      );
      rec(req, vm, userId, 'upload_url', final, {
        host: target.host,
        provider: target.provider,
        overwrite: b.overwrite,
      });
      return toPublicJob(job, false);
    },
  );

  /** Log operasi file di VM ini (dari audit log): siapa, kapan, apa, hasilnya. Tanpa isi file. */
  app.get(
    '/api/vms/:vmId/files/log',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      const { limit } = z
        .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
        .parse(req.query);
      const rows = ctx.db
        .prepare(
          `SELECT a.id, a.ts, a.action, a.target, a.result, a.meta, u.email AS email
           FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
           WHERE a.vm_id = ? AND a.action LIKE 'files.%'
           ORDER BY a.id DESC LIMIT ?`,
        )
        .all(vm.id, limit) as {
        id: number;
        ts: number;
        action: string;
        target: string | null;
        result: string;
        meta: string | null;
        email: string | null;
      }[];
      return {
        items: rows.map((r) => ({
          id: r.id,
          ts: r.ts,
          user: r.email ?? 'sistem',
          action: r.action.slice('files.'.length),
          target: r.target,
          result: r.result,
          meta: parseMeta(r.meta),
        })),
      };
    },
  );
}
