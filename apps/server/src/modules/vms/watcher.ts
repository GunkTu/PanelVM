import type { Ctx } from '../../context.js';
import type { VmRow } from '../../rbac/index.js';
import { openSsh } from '../../ssh/connect.js';
import { execRemote } from '../../ssh/exec.js';
import { notify, notifyAdmins } from '../notifications/service.js';
import { sshTargetFor } from './service.js';

/** Putaran gagal berturut-turut sebelum VM yang tadinya online dinyatakan offline. */
export const FAILED_ROUNDS_BEFORE_OFFLINE = 2;
const PROBE_DEADLINE_MS = 12_000;

/** Koneksi yang macet bisa menggantung lama sebelum keepalive menutupnya; pemeriksaan tidak boleh ikut menunggu. */
const withDeadline = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('pemeriksaan kehabisan waktu')), ms);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });

/**
 * Memeriksa semua VM yang host key-nya sudah disetujui secara berkala (koneksi SSH + perintah `true`),
 * memperbarui status online/offline, dan memberi notifikasi HANYA saat status berubah. Satu kegagalan sesaat
 * tidak langsung menjadikan VM offline: tiap putaran mencoba dua kali, dan perlu dua putaran gagal berturut-turut.
 */
export class VmWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly ctx: Ctx,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    if (this.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.checkAll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async checkAll(): Promise<void> {
    if (this.running) return; // jangan menumpuk bila pemeriksaan sebelumnya belum selesai
    this.running = true;
    try {
      const vms = this.ctx.db
        .prepare('SELECT * FROM vms WHERE host_key_fingerprint IS NOT NULL')
        .all() as VmRow[];
      await Promise.all(vms.map((vm) => this.checkOne(vm)));
    } finally {
      this.running = false;
    }
  }

  /** VM baru saja terjangkau lewat jalur lain: hitungan gagalnya dimulai dari nol lagi. */
  reachable(vmId: string): void {
    this.failures.delete(vmId);
  }

  /** Coba lewat koneksi bersama. */
  private async probeShared(vm: VmRow): Promise<boolean> {
    const lease = await this.ctx.pool.acquire(vm.id, sshTargetFor(this.ctx, vm));
    try {
      return (await execRemote(lease.client, ['true'], { timeoutMs: 8000 })).code === 0;
    } finally {
      lease.release();
    }
  }

  /** Coba lagi dengan koneksi baru yang terpisah, karena koneksi lama bisa saja sudah basi. */
  private async probeFresh(vm: VmRow): Promise<boolean> {
    this.ctx.pool.discardIfIdle(vm.id);
    const client = await openSsh(sshTargetFor(this.ctx, vm));
    try {
      return (await execRemote(client, ['true'], { timeoutMs: 8000 })).code === 0;
    } finally {
      client.end();
    }
  }

  async checkOne(vm: VmRow): Promise<boolean> {
    const { db } = this.ctx;
    const before = (
      db.prepare('SELECT status FROM vms WHERE id = ?').get(vm.id) as
        { status: VmRow['status'] } | undefined
    )?.status;
    if (before === undefined) return false;
    const attempt = (p: () => Promise<boolean>) =>
      withDeadline(p(), PROBE_DEADLINE_MS).catch(() => false);
    const online =
      (await attempt(() => this.probeShared(vm))) || (await attempt(() => this.probeFresh(vm)));

    if (online) this.failures.delete(vm.id);
    else {
      const n = (this.failures.get(vm.id) ?? 0) + 1;
      this.failures.set(vm.id, n);
      // Baru sekali gagal pada VM yang tadinya online: tunggu putaran berikutnya.
      if (before === 'online' && n < FAILED_ROUNDS_BEFORE_OFFLINE) return false;
    }
    db.prepare('UPDATE vms SET status = ? WHERE id = ?').run(online ? 'online' : 'offline', vm.id);

    if (before === 'online' && !online)
      this.announce(
        vm,
        'vm_offline',
        `VM "${vm.name}" tidak bisa dijangkau`,
        `Panel gagal terhubung ke VM "${vm.name}" lewat SSH. Periksa apakah VM menyala dan firewall mengizinkan SSH dari VM panel.`,
      );
    if (before === 'offline' && online)
      this.announce(
        vm,
        'vm_online',
        `VM "${vm.name}" kembali online`,
        `Panel kembali terhubung ke VM "${vm.name}".`,
      );
    return online;
  }

  private announce(vm: VmRow, type: string, title: string, message: string): void {
    const { db, audit } = this.ctx;
    notifyAdmins(db, type, title, message);
    const owner = db
      .prepare(
        'SELECT a.user_id AS id, u.role FROM vm_access a JOIN users u ON u.id = a.user_id WHERE a.vm_id = ?',
      )
      .get(vm.id) as { id: string; role: string } | undefined;
    if (owner && owner.role !== 'admin') notify(db, owner.id, type, title, message);
    audit.record({
      vmId: vm.id,
      action: `vm.${type === 'vm_offline' ? 'went_offline' : 'came_online'}`,
      target: vm.name,
      result: 'ok',
    });
  }
}
