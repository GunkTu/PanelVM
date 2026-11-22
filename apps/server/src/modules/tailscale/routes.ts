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

  async function readStatus(vm: VmRow, lease: Lease): Promise<TailscaleStatus> {
    if ((await run(vm, lease, ['sh', '-c', 'command -v tailscale'])).code !== 0)
      return {
        installed: false,
        state: 'not_installed',
        ips: [],
        hostname: null,
        tailnet: null,
        authUrl: null,
      };
    const r = await run(vm, lease, ['tailscale', 'status', '--json']);
    if (r.code !== 0 && !r.stdout.trim().startsWith('{'))
      return {
        installed: true,
        state: 'daemon_off',
        ips: [],
        hostname: null,
        tailnet: null,
        authUrl: null,
      };
    return { installed: true, ...parseStatus(r.stdout) };
  }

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
        await run(vm, lease, ['systemctl', 'enable', '--now', 'tailscaled']);
        if (cur.state !== 'running')
          await run(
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
