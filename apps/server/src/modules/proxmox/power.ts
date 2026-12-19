import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, requireActive, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import { rateLimit } from '../../ratelimit.js';
import { assertVmAccess } from '../../rbac/index.js';
import { clientFor, type ConnRow } from './service.js';

interface Link {
  connection_id: string;
  node: string;
  vmid: number;
  kind: 'qemu' | 'lxc';
}

/** Perintah satu baris untuk node Proxmox. vmid selalu angka dari database panel (bukan input pengguna). */
export const tunCommand = (vmid: number): string =>
  `pct set ${vmid} --dev0 /dev/net/tun,mode=0666 && pct reboot ${vmid}`;

const params = z.object({ vmId: z.string().uuid() });

/**
 * Tombol daya VM yang dibuat lewat panel. Hanya "restart" (reboot ACPI yang rapi); tidak ada matikan paksa dan
 * tidak ada hapus. Pemilik VM dan admin boleh, karena pemilik sudah root di VM-nya dan bisa menjalankan `reboot`
 * sendiri lewat terminal. VM yang didaftarkan manual (tanpa tautan Proxmox) tidak punya tombol ini.
 */
export function powerRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const linkOf = (vmId: string): { link: Link; conn: ConnRow } | null => {
    const link = db
      .prepare('SELECT connection_id, node, vmid, kind FROM vm_proxmox WHERE vm_id = ?')
      .get(vmId) as Link | undefined;
    if (!link) return null;
    const conn = db
      .prepare('SELECT * FROM proxmox_connections WHERE id = ?')
      .get(link.connection_id) as ConnRow | undefined;
    return conn ? { link, conn } : null;
  };

  app.get('/api/vms/:vmId/power', { onRequest: requireActive }, async (req) => {
    const { vmId } = params.parse(req.params);
    assertVmAccess(db, actor(req), vmId);
    const found = linkOf(vmId);
    if (!found) return { available: false, status: null, kind: null };
    // Nomor guest hanya untuk admin (dipakai menampilkan perintah pct yang tepat).
    const guest =
      actor(req).role === 'admin' ? { node: found.link.node, vmid: found.link.vmid } : {};
    try {
      const s = await clientFor(ctx, found.conn).get<{ status?: string }>(
        `/nodes/${found.link.node}/${found.link.kind}/${found.link.vmid}/status/current`,
      );
      return {
        available: true,
        status: s.status === 'running' ? 'running' : 'stopped',
        kind: found.link.kind,
        ...guest,
      };
    } catch {
      return { available: true, status: null, kind: found.link.kind, ...guest };
    }
  });

  app.post(
    '/api/vms/:vmId/power/reboot',
    { config: rateLimit(3), onRequest: requireActive },
    async (req) => {
      const { vmId } = params.parse(req.params);
      const user = actor(req);
      const vm = assertVmAccess(db, user, vmId);
      const found = linkOf(vmId);
      if (!found) {
        throw new AppError(
          409,
          'power_unavailable',
          'VM ini tidak dibuat lewat panel, jadi panel tidak tahu letaknya di Proxmox. Restart dari terminal (perintah reboot) atau langsung dari Proxmox.',
        );
      }
      const client = clientFor(ctx, found.conn);
      try {
        await client.post(
          `/nodes/${found.link.node}/${found.link.kind}/${found.link.vmid}/status/reboot`,
        );
      } catch (e) {
        audit.record({
          userId: user.id,
          vmId,
          ip: req.ip,
          action: 'vm.reboot',
          target: vm.name,
          result: 'fail',
        });
        throw e;
      }
      audit.record({
        userId: user.id,
        vmId,
        ip: req.ip,
        action: 'vm.reboot',
        target: vm.name,
        result: 'ok',
      });
      return { ok: true };
    },
  );

  /**
   * Aktifkan perangkat TUN (untuk Tailscale/VPN) pada CT yang sudah ada. Hanya admin, hanya CT (LXC) yang tertaut ke
   * Proxmox. Perubahan baru berlaku setelah CT di-restart; dengan `restart: true` panel me-reboot CT sekalian
   * (reboot biasa, bukan stop paksa).
   */
  app.post(
    '/api/vms/:vmId/power/enable-tun',
    { config: rateLimit(5), onRequest: [requireActive, requireAdmin] },
    async (req) => {
      const { vmId } = params.parse(req.params);
      const { restart } = z.object({ restart: z.boolean().default(true) }).parse(req.body ?? {});
      const user = actor(req);
      const vm = assertVmAccess(db, user, vmId);
      const found = linkOf(vmId);
      if (!found || found.link.kind !== 'lxc') {
        throw new AppError(
          409,
          'tun_unavailable',
          'Hanya CT (LXC) yang dibuat lewat panel yang bisa diaktifkan TUN dari sini. Untuk VM biasa TUN tidak perlu diatur. Untuk CT yang didaftarkan manual, aktifkan lewat shell node Proxmox (lihat docs/PROXMOX.md).',
        );
      }
      const client = clientFor(ctx, found.conn);
      const base = `/nodes/${found.link.node}/lxc/${found.link.vmid}`;
      const rec = (result: 'ok' | 'fail', step: string) =>
        audit.record({
          userId: user.id,
          vmId,
          ip: req.ip,
          action: 'vm.enable_tun',
          target: vm.name,
          result,
          meta: { step, restart },
        });
      try {
        await client.put(`${base}/config`, { dev0: '/dev/net/tun,mode=0666' });
      } catch (e) {
        rec('fail', 'config');
        // Proxmox hanya mengizinkan root@pam (bukan token API) mengatur perangkat passthrough pada CT, jadi penolakan
        // di sini umum terjadi. Beri perintah satu baris yang tepat untuk dijalankan di Shell node.
        throw new AppError(
          409,
          'tun_needs_root',
          `Proxmox menolak pengaturan TUN lewat token API panel (perangkat CT hanya boleh diubah oleh root@pam). Buka Shell node "${found.link.node}" di Proxmox lalu jalankan: ${tunCommand(found.link.vmid)} Setelah CT menyala lagi, buka halaman Akses Remote ini kembali.${e instanceof AppError && e.status !== 403 ? ` Rincian: ${e.message.slice(0, 160)}` : ''}`,
        );
      }
      db.prepare('UPDATE vms SET tun_ok = NULL WHERE id = ?').run(vmId);
      if (restart) {
        try {
          await client.post(`${base}/status/reboot`);
        } catch (e) {
          rec('fail', 'reboot');
          throw e;
        }
      }
      rec('ok', restart ? 'config+reboot' : 'config');
      return { ok: true, restarted: restart };
    },
  );
}
