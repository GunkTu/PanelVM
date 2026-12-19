import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actor, requireActive } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess, type VmRow } from '../../rbac/index.js';
import { execRemote, type ExecResult } from '../../ssh/exec.js';
import type { Lease } from '../../ssh/pool.js';
import { privOpts, withVm } from '../vms/service.js';

const vmParams = z.object({ vmId: z.string().uuid() });

export const ENV_FILE = '/etc/cloudflared/panel.env';
export const UNIT_NAME = 'cloudflared-panel';
export const UNIT_FILE = `/etc/systemd/system/${UNIT_NAME}.service`;

/**
 * Unit systemd statis. Token TIDAK ada di sini maupun di argumen proses (terlihat lewat `ps`): ia dibaca dari
 * EnvironmentFile (izin 600, hanya root) sebagai variabel TUNNEL_TOKEN.
 */
export const UNIT_CONTENT = `[Unit]
Description=Cloudflare Tunnel (dikelola PanelVM)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;

/**
 * Ambil token tunnel dari teks yang ditempel pengguna. Cloudflare menampilkan perintah lengkap
 * ("sudo cloudflared service install eyJ..."), jadi ambil bagian token saja. Token tunnel adalah base64 (diawali
 * "eyJ") sehingga hanya berisi huruf, angka, dan beberapa tanda.
 */
export function extractToken(raw: string): string | null {
  const parts = raw.trim().split(/\s+/);
  const token = parts.find((p) => p.startsWith('eyJ')) ?? (parts.length === 1 ? parts[0]! : '');
  return /^[A-Za-z0-9+/=_-]{40,2000}$/.test(token) && token.startsWith('eyJ') ? token : null;
}

/** Bersihkan keluaran log untuk ditampilkan; potong panjangnya dan buang token bila sempat tercetak. */
export function cleanLog(raw: string, max = 500): string | null {
  const t = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/eyJ[A-Za-z0-9+/=_-]{20,}/g, '[token disembunyikan]')
    .trim();
  return t ? t.slice(-max) : null;
}

export type TunnelState = 'not_installed' | 'not_configured' | 'running' | 'stopped' | 'failing';

export interface TunnelStatus {
  installed: boolean;
  version: string | null;
  configured: boolean;
  state: TunnelState;
  /** Beberapa baris log terakhir layanan (token disaring). */
  log: string | null;
}

/**
 * Cloudflare Tunnel untuk situs di VM: cloudflared dipasang dari repositori resmi dan dijalankan sebagai layanan
 * systemd `cloudflared-panel` dengan token tunnel dari dashboard Cloudflare (remotely-managed). Token hanya
 * dikirim lewat stdin ke berkas izin 600 di VM; tidak pernah ke argumen perintah, log, audit, atau respons.
 */
export function cloudflaredRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { audit } = ctx;
  const access = (req: FastifyRequest): { vm: VmRow; userId: string } => {
    const { vmId } = vmParams.parse(req.params);
    const user = actor(req);
    return { vm: assertVmAccess(ctx.db, user, vmId, 'software'), userId: user.id };
  };
  const rec = (
    req: FastifyRequest,
    vm: VmRow,
    userId: string,
    action: string,
    result: 'ok' | 'fail' = 'ok',
  ) =>
    audit.record({
      userId,
      vmId: vm.id,
      ip: req.ip,
      action: `cloudflared.${action}`,
      target: vm.name,
      result,
    });
  const run = (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    opts: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<ExecResult> =>
    execRemote(lease.client, argv, {
      ...privOpts(vm),
      timeoutMs: opts.timeoutMs ?? 20_000,
      ...opts,
    });

  async function readStatus(vm: VmRow, lease: Lease): Promise<TunnelStatus> {
    const ver = await run(vm, lease, ['cloudflared', '--version']);
    if (ver.code !== 0)
      return {
        installed: false,
        version: null,
        configured: false,
        state: 'not_installed',
        log: null,
      };
    const version = cleanLog(ver.stdout, 80)?.split('\n')[0] ?? null;
    const configured = (await run(vm, lease, ['test', '-f', ENV_FILE])).code === 0;
    if (!configured)
      return { installed: true, version, configured, state: 'not_configured', log: null };
    const active = (await run(vm, lease, ['systemctl', 'is-active', UNIT_NAME])).stdout.trim();
    const state: TunnelState =
      active === 'active' ? 'running' : active === 'inactive' ? 'stopped' : 'failing';
    const log = await run(vm, lease, [
      'journalctl',
      '-u',
      UNIT_NAME,
      '-n',
      '8',
      '--no-pager',
      '-o',
      'cat',
    ]);
    return {
      installed: true,
      version,
      configured,
      state,
      log: log.code === 0 ? cleanLog(log.stdout) : null,
    };
  }

  const must = async (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    what: string,
    opts: { stdin?: string } = {},
  ): Promise<void> => {
    const r = await run(vm, lease, argv, opts);
    if (r.code !== 0)
      throw new AppError(
        422,
        'cloudflared_failed',
        `Gagal ${what} di VM${cleanLog(r.stderr || r.stdout, 200) ? `: ${cleanLog(r.stderr || r.stdout, 200)}` : ''}. Pastikan VM online dan akun SSH panel punya hak root, lalu coba lagi.`,
      );
  };

  app.get(
    '/api/vms/:vmId/cloudflared',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      return withVm(ctx, vm, (lease) => readStatus(vm, lease));
    },
  );

  /** Simpan token, pasang unit systemd, lalu nyalakan. Token hanya lewat stdin. */
  app.post(
    '/api/vms/:vmId/cloudflared/connect',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const body = z.object({ token: z.string().min(40).max(4000) }).safeParse(req.body ?? {});
      const token = body.success ? extractToken(body.data.token) : null;
      if (!token)
        throw new AppError(
          400,
          'invalid_token',
          'Token tidak dikenali. Salin token dari halaman "Install and run connectors" di dashboard Cloudflare: string panjang yang diawali "eyJ" (boleh juga seluruh perintah yang ditampilkan Cloudflare), lalu tempel lagi.',
        );
      const st = await withVm(ctx, vm, async (lease) => {
        const cur = await readStatus(vm, lease);
        if (!cur.installed)
          throw new AppError(
            409,
            'cloudflared_missing',
            'cloudflared belum terpasang di VM ini. Klik "Pasang cloudflared" dulu.',
          );
        await must(
          vm,
          lease,
          ['mkdir', '-p', '-m', '755', '/etc/cloudflared'],
          'menyiapkan folder',
        );
        // Token lewat stdin ke berkas izin 600; skrip tetap, tanpa interpolasi.
        await must(vm, lease, ['sh', '-c', `umask 077 && cat > ${ENV_FILE}`], 'menyimpan token', {
          stdin: `TUNNEL_TOKEN=${token}\n`,
        });
        await must(vm, lease, ['tee', UNIT_FILE], 'menulis layanan systemd', {
          stdin: UNIT_CONTENT,
        });
        await must(vm, lease, ['systemctl', 'daemon-reload'], 'memuat ulang systemd');
        await run(vm, lease, ['systemctl', 'reset-failed', UNIT_NAME]);
        await must(vm, lease, ['systemctl', 'enable', UNIT_NAME], 'mengaktifkan layanan');
        await must(vm, lease, ['systemctl', 'restart', UNIT_NAME], 'menyalakan layanan');
        // Beri waktu cloudflared membuat koneksi ke Cloudflare sebelum status dibaca.
        await run(vm, lease, ['sleep', '3']);
        return readStatus(vm, lease);
      });
      rec(req, vm, userId, 'connect', st.state === 'running' ? 'ok' : 'fail');
      return st;
    },
  );

  /** Matikan tunnel dan hapus token dari VM. Situs tidak lagi online lewat Cloudflare sampai disambungkan lagi. */
  app.post(
    '/api/vms/:vmId/cloudflared/disconnect',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const st = await withVm(ctx, vm, async (lease) => {
        await run(vm, lease, ['systemctl', 'disable', '--now', UNIT_NAME]);
        await must(
          vm,
          lease,
          ['rm', '-f', '--', ENV_FILE, UNIT_FILE],
          'menghapus token dan layanan',
        );
        await run(vm, lease, ['systemctl', 'daemon-reload']);
        return readStatus(vm, lease);
      });
      rec(req, vm, userId, 'disconnect');
      return st;
    },
  );
}
