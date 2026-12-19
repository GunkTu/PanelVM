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
/** Nama perangkat di tailnet: label DNS huruf kecil. */
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/;
const AUTH_URL_RE = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/?=&%-]{1,300}$/;

export interface TailscaleStatus {
  installed: boolean;
  /** running = tersambung; needs_login = menunggu login; stopped = diputus; daemon_off = layanan tailscaled mati. */
  state:
    'not_installed' | 'running' | 'needs_login' | 'stopped' | 'starting' | 'daemon_off' | 'unknown';
  ips: string[];
  hostname: string | null;
  tailnet: string | null;
  authUrl: string | null;
  /** Apakah /dev/net/tun ada di VM (false pada CT yang belum mengaktifkan TUN). */
  tun?: boolean;
  /**
   * Mode tailscaled yang dikonfigurasi: tun (antarmuka jaringan penuh) atau userspace (tanpa /dev/net/tun; koneksi masuk
   * ke IP Tailscale, mis. SSH, tetap diteruskan ke VM). null = belum terpasang.
   */
  mode?: 'tun' | 'userspace' | null;
  /** Hanya saat daemon_off: beberapa baris log terakhir tailscaled untuk membantu diagnosis. */
  reason?: string | null;
}

const DEFAULTS_FILE = '/etc/default/tailscaled';
/** Isi berkas opsi tailscaled (paket Debian/Ubuntu membacanya lewat systemd). Statis, tanpa input pengguna. */
export const tailscaledDefaults = (userspace: boolean): string =>
  `PORT="41641"\nFLAGS="${userspace ? '--tun=userspace-networking' : ''}"\n`;

/** Bersihkan keluaran log untuk ditampilkan: tanpa karakter kontrol, dibatasi panjangnya. */
export function cleanLog(raw: string, max = 500): string | null {
  const t = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
  return t ? t.slice(-max) : null;
}

/** Uraikan keluaran `tailscale status --json` dengan toleran terhadap field yang hilang. */
export function parseStatus(json: string): Omit<TailscaleStatus, 'installed'> {
  let j: {
    BackendState?: string;
    AuthURL?: string;
    TailscaleIPs?: string[];
    Self?: { HostName?: string; TailscaleIPs?: string[] };
    CurrentTailnet?: { Name?: string };
  };
  try {
    j = JSON.parse(json) as typeof j;
  } catch {
    return { state: 'unknown', ips: [], hostname: null, tailnet: null, authUrl: null };
  }
  const backend = (j.BackendState ?? '').toLowerCase();
  const state: TailscaleStatus['state'] =
    backend === 'running'
      ? 'running'
      : backend === 'needslogin' || backend === 'needsmachineauth'
        ? 'needs_login'
        : backend === 'stopped'
          ? 'stopped'
          : backend === 'starting'
            ? 'starting'
            : 'unknown';
  const ips = (j.Self?.TailscaleIPs ?? j.TailscaleIPs ?? []).filter(
    (ip) => typeof ip === 'string' && /^[0-9a-fA-F:.]{3,45}$/.test(ip),
  );
  const authUrl = typeof j.AuthURL === 'string' && AUTH_URL_RE.test(j.AuthURL) ? j.AuthURL : null;
  return {
    state,
    ips,
    hostname: typeof j.Self?.HostName === 'string' ? j.Self.HostName.slice(0, 100) : null,
    tailnet:
      typeof j.CurrentTailnet?.Name === 'string' ? j.CurrentTailnet.Name.slice(0, 100) : null,
    authUrl: state === 'needs_login' ? authUrl : null,
  };
}

/**
 * Akses remote lewat Tailscale: VM bergabung ke jaringan Tailscale milik AKUN YANG LOGIN (mis. akun teman sendiri),
 * bukan ke jaringan admin. Panel hanya menjalankan perintah tetap; kunci/token login tidak pernah lewat panel (login
 * dilakukan pengguna di browser lewat tautan sekali pakai). Subnet route dan DNS tailnet sengaja dimatikan agar VM
 * tidak membuka jalan ke server lain.
 */
export function tailscaleRoutes(app: FastifyInstance, ctx: Ctx): void {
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
      action: `tailscale.${action}`,
      target: vm.name,
      result,
    });
  const run = (vm: VmRow, lease: Lease, argv: string[], timeoutMs = 20_000): Promise<ExecResult> =>
    execRemote(lease.client, argv, { ...privOpts(vm), timeoutMs });

  const must = async (
    vm: VmRow,
    lease: Lease,
    argv: string[],
    what: string,
    opts: { stdin?: string } = {},
  ): Promise<void> => {
    const r = await execRemote(lease.client, argv, { ...privOpts(vm), timeoutMs: 20_000, ...opts });
    if (r.code !== 0)
      throw new AppError(
        422,
        'tailscale_failed',
        `Gagal ${what} di VM${cleanLog(r.stderr || r.stdout, 200) ? `: ${cleanLog(r.stderr || r.stdout, 200)}` : ''}. Pastikan VM online dan akun SSH panel punya hak root, lalu coba lagi.`,
      );
  };

  /** Cek /dev/net/tun dan simpan hasilnya (dipakai menyembunyikan Akses Remote dari client bila CT belum punya TUN). */
  async function probeTun(vm: VmRow, lease: Lease): Promise<boolean> {
    const tun = (await run(vm, lease, ['test', '-c', '/dev/net/tun'])).code === 0;
    ctx.db
      .prepare('UPDATE vms SET tun_ok = ? WHERE id = ? AND (tun_ok IS NULL OR tun_ok != ?)')
      .run(tun ? 1 : 0, vm.id, tun ? 1 : 0);
    return tun;
  }

  async function readStatus(vm: VmRow, lease: Lease): Promise<TailscaleStatus> {
    const tun = await probeTun(vm, lease);
    if ((await run(vm, lease, ['sh', '-c', 'command -v tailscale'])).code !== 0)
      return {
        tun,
        installed: false,
        state: 'not_installed',
        ips: [],
        hostname: null,
        tailnet: null,
        authUrl: null,
      };
    const mode: 'tun' | 'userspace' =
      (await run(vm, lease, ['grep', '-qs', 'userspace-networking', DEFAULTS_FILE])).code === 0
        ? 'userspace'
        : 'tun';
    const r = await run(vm, lease, ['tailscale', 'status', '--json']);
    if (r.code !== 0 && !r.stdout.trim().startsWith('{')) {
      const log = await run(vm, lease, [
        'journalctl',
        '-u',
        'tailscaled',
        '-n',
        '6',
        '--no-pager',
        '-o',
        'cat',
      ]);
      return {
        installed: true,
        state: 'daemon_off',
        ips: [],
        hostname: null,
        tailnet: null,
        authUrl: null,
        tun,
        mode,
        reason: log.code === 0 ? cleanLog(log.stdout) : null,
      };
    }
    return { installed: true, tun, mode, ...parseStatus(r.stdout) };
  }

  /** Galat jelas saat tailscaled tidak mau jalan: sertakan log terakhir dan langkah berikutnya. */
  const daemonError = (st: TailscaleStatus): AppError =>
    new AppError(
      422,
      'tailscale_daemon_off',
      `Layanan Tailscale (tailscaled) tidak bisa dijalankan di VM ini (mode ${st.mode === 'userspace' ? 'tanpa TUN' : 'TUN'}).${st.reason ? ` Log terakhir: ${st.reason.replace(/\s+/g, ' ').slice(-200)}` : ''} Coba klik Hubungkan lagi; bila tetap gagal, buka Terminal dan jalankan "systemctl status tailscaled" lalu hubungi admin dengan hasilnya.`,
    );

  app.get(
    '/api/vms/:vmId/tailscale',
    { config: rateLimit(60), onRequest: requireActive },
    async (req) => {
      const { vm } = access(req);
      const st = await withVm(ctx, vm, (lease) => readStatus(vm, lease));
      return { ...st, sshUser: vm.ssh_user };
    },
  );

  /**
   * Mulai sambungan. `tailscale up` menunggu login, jadi dijalankan dengan batas waktu pendek; tautan login lalu
   * dibaca dari status. Setelah pengguna login di browser, status berubah menjadi running dengan sendirinya.
   */
  app.post(
    '/api/vms/:vmId/tailscale/connect',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const body = z
        .object({
          hostname: z
            .string()
            .regex(
              HOSTNAME_RE,
              'Nama perangkat: huruf kecil, angka, dan tanda hubung (maks. 42 karakter).',
            )
            .optional(),
        })
        .parse(req.body ?? {});
      const fallback = vm.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 42);
      const hostname = body.hostname ?? (HOSTNAME_RE.test(fallback) ? fallback : 'vm-panel');
      const st = await withVm(ctx, vm, async (lease) => {
        const cur = await readStatus(vm, lease);
        if (!cur.installed)
          throw new AppError(
            409,
            'tailscale_missing',
            'Tailscale belum terpasang di VM ini. Klik "Pasang Tailscale" dulu.',
          );
        // VM biasa kadang belum memuat modul tun; di CT perintah ini gagal dan tidak berpengaruh.
        let tun = cur.tun === true;
        if (!tun) {
          await run(vm, lease, ['modprobe', 'tun']);
          tun = await probeTun(vm, lease);
        }
        // Tanpa /dev/net/tun (umum di CT), jalankan tailscaled dalam mode userspace: koneksi masuk ke IP Tailscale
        // (SSH, dll.) tetap diteruskan ke VM. Dengan TUN, pakai mode antarmuka penuh.
        const modeChanged = (cur.mode === 'userspace') === tun;
        if (modeChanged)
          await must(vm, lease, ['tee', DEFAULTS_FILE], 'menulis pengaturan tailscaled', {
            stdin: tailscaledDefaults(!tun),
          });
        // Setelah gagal berulang, systemd menolak start ("start request repeated too quickly") sampai direset.
        await run(vm, lease, ['systemctl', 'reset-failed', 'tailscaled']);
        await run(vm, lease, ['systemctl', 'enable', '--now', 'tailscaled']);
        if (modeChanged) await run(vm, lease, ['systemctl', 'restart', 'tailscaled']);
        // tailscaled butuh sesaat untuk siap; beri 2 kali kesempatan sebelum menyimpulkan layanan gagal jalan.
        let now = await readStatus(vm, lease);
        for (let i = 0; i < 2 && now.state === 'daemon_off'; i++) {
          await run(vm, lease, ['sleep', '2']);
          now = await readStatus(vm, lease);
        }
        if (now.state === 'daemon_off') throw daemonError(now);
        if (now.state !== 'running') {
          const up = await run(
            vm,
            lease,
            [
              'timeout',
              '15',
              'tailscale',
              'up',
              `--hostname=${hostname}`,
              '--accept-dns=false',
              '--accept-routes=false',
              '--reset',
            ],
            25_000,
          );
          // 124 = batas waktu `timeout` (normal: `up` menunggu login). Selain itu berarti benar-benar gagal.
          if (up.code !== 0 && up.code !== 124)
            throw new AppError(
              422,
              'tailscale_failed',
              `Tailscale gagal dihubungkan: ${cleanLog(up.stderr || up.stdout, 200) ?? 'tanpa pesan'}. Coba lagi; bila terus gagal, periksa koneksi internet VM atau hubungi admin.`,
            );
        }
        return readStatus(vm, lease);
      });
      rec(req, vm, userId, 'connect');
      return { ...st, sshUser: vm.ssh_user };
    },
  );

  app.post(
    '/api/vms/:vmId/tailscale/disconnect',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const st = await withVm(ctx, vm, async (lease) => {
        const r = await run(vm, lease, ['tailscale', 'down']);
        if (r.code !== 0 && r.code !== 127)
          throw new AppError(
            422,
            'tailscale_failed',
            `Gagal memutus Tailscale: ${(r.stderr || r.stdout).trim().slice(0, 200) || 'tanpa pesan'}`,
          );
        return readStatus(vm, lease);
      });
      rec(req, vm, userId, 'disconnect');
      return { ...st, sshUser: vm.ssh_user };
    },
  );

  /** Keluar dari akun Tailscale: perangkat dilepas dari tailnet; untuk tersambung lagi perlu login baru. */
  app.post(
    '/api/vms/:vmId/tailscale/logout',
    { config: rateLimit(10), onRequest: requireActive },
    async (req) => {
      const { vm, userId } = access(req);
      const st = await withVm(ctx, vm, async (lease) => {
        const r = await run(vm, lease, ['tailscale', 'logout']);
        if (r.code !== 0 && r.code !== 127)
          throw new AppError(
            422,
            'tailscale_failed',
            `Gagal keluar dari akun Tailscale: ${(r.stderr || r.stdout).trim().slice(0, 200) || 'tanpa pesan'}`,
          );
        return readStatus(vm, lease);
      });
      rec(req, vm, userId, 'logout');
      return { ...st, sshUser: vm.ssh_user };
    },
  );
}
