import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import { notify, notifyAdmins } from '../notifications/service.js';

type Db = Ctx['db'];

export const DAY_MS = 86_400_000;
/** Peringatan "hampir habis" dikirim saat sisa masa sewa sudah selewat batas ini. */
export const WARN_DAYS = 7;

export interface BillingRow {
  vm_id: string;
  plan_label: string;
  started_at: number;
  monthly_price: number;
  paid_until: number;
  preview_mode: 'follow' | 'permanent';
  preview_extra_months: number;
  note: string;
  notified_stage: number;
  created_at: number;
  updated_at: number;
}

export type BillingStatus = 'active' | 'expiring' | 'expired';

/** Tambah bulan kalender (UTC). Tanggal 31 + 1 bulan jatuh di akhir bulan berikutnya, bukan melompat ke bulan setelahnya. */
export function addMonths(ts: number, months: number): number {
  const d = new Date(ts);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}

export function statusOf(paidUntil: number, now = Date.now()): BillingStatus {
  if (paidUntil <= now) return 'expired';
  return paidUntil - now <= WARN_DAYS * DAY_MS ? 'expiring' : 'active';
}

/** Sisa hari (dibulatkan ke atas); negatif/nol bila sudah habis. */
export function daysLeft(paidUntil: number, now = Date.now()): number {
  return Math.ceil((paidUntil - now) / DAY_MS);
}

export function getBilling(db: Db, vmId: string): BillingRow | undefined {
  return db.prepare('SELECT * FROM vm_billing WHERE vm_id = ?').get(vmId) as BillingRow | undefined;
}

/** Perpanjang `from` sebanyak bulan kalender lalu hari. */
export function addPeriod(from: number, months: number, days: number): number {
  return addMonths(from, months) + days * DAY_MS;
}

/** Teks lama paket, mis. "7 hari", "1 bulan", "1 bulan 15 hari". */
export function durationText(months: number, days: number): string {
  const parts: string[] = [];
  if (months > 0) parts.push(`${months} bulan`);
  if (days > 0) parts.push(`${days} hari`);
  return parts.join(' ') || '0 hari';
}

/**
 * Batas akhir preview web sebuah VM: akhir masa sewa VM ditambah bulan tambahan dari admin.
 * `null` = tidak dibatasi sewa (belum ada data sewa, atau admin menetapkan preview permanen).
 */
export function previewDeadline(db: Db, vmId: string): number | null {
  const b = getBilling(db, vmId);
  if (!b || b.preview_mode === 'permanent') return null;
  return addMonths(b.paid_until, b.preview_extra_months);
}

/** true bila VM punya data sewa dan masa sewanya sudah habis. VM tanpa data sewa tidak dibatasi. */
export function isRentalExpired(db: Db, vmId: string, now = Date.now()): boolean {
  const b = getBilling(db, vmId);
  return !!b && b.paid_until <= now;
}

/**
 * Guard sewa untuk modul yang diblokir saat sewa habis (terminal). Hanya berlaku untuk client; admin tetap bisa masuk
 * untuk mengurus VM-nya.
 */
export function assertRentalActive(
  db: Db,
  actor: { role: 'admin' | 'client' },
  vm: { id: string; name: string },
): void {
  if (actor.role === 'admin') return;
  if (isRentalExpired(db, vm.id)) {
    throw new AppError(
      403,
      'rental_expired',
      `Masa sewa VM ${vm.name} sudah berakhir, jadi terminal tidak bisa dibuka. Hubungi admin untuk memperpanjang sewa.`,
    );
  }
}

/** Client pemilik VM (satu VM = satu client), atau undefined. */
export function vmOwner(
  db: Db,
  vmId: string,
): { id: string; email: string; status: string } | undefined {
  return db
    .prepare(
      'SELECT u.id, u.email, u.status FROM vm_access va JOIN users u ON u.id = va.user_id WHERE va.vm_id = ?',
    )
    .get(vmId) as { id: string; email: string; status: string } | undefined;
}

/**
 * Sapuan berkala: (1) putuskan sesi terminal CLIENT di VM yang sewanya habis, (2) kirim notifikasi sekali per tahap
 * (hampir habis, lalu habis). Pembayaran/paket baru mereset tahap, jadi periode berikutnya diingatkan lagi.
 */
export function sweepBilling(ctx: Ctx, now = Date.now()): void {
  const { db } = ctx;
  const rows = db
    .prepare(`SELECT b.*, v.name AS vm_name FROM vm_billing b JOIN vms v ON v.id = b.vm_id`)
    .all() as (BillingRow & { vm_name: string })[];
  for (const b of rows) {
    const st = statusOf(b.paid_until, now);
    if (st === 'expired') {
      ctx.terminals.closeByVm(b.vm_id, `Masa sewa VM ${b.vm_name} berakhir`, { skipAdmin: true });
    }
    const stage = st === 'expired' ? 2 : st === 'expiring' ? 1 : 0;
    if (stage <= b.notified_stage) continue;
    db.prepare('UPDATE vm_billing SET notified_stage = ? WHERE vm_id = ?').run(stage, b.vm_id);
    const owner = vmOwner(db, b.vm_id);
    if (stage === 1) {
      const d = daysLeft(b.paid_until, now);
      if (owner?.status === 'active')
        notify(
          db,
          owner.id,
          'billing_expiring',
          `Sewa VM ${b.vm_name} hampir habis`,
          `Masa sewa VM ${b.vm_name} berakhir ${d} hari lagi. Hubungi admin untuk memperpanjang agar terminal dan preview web tidak terhenti.`,
        );
      notifyAdmins(
        db,
        'billing_expiring',
        'Sewa VM hampir habis',
        `${b.vm_name}${owner ? ` (${owner.email})` : ''}: sisa ${d} hari.`,
      );
    } else {
      if (owner?.status === 'active')
        notify(
          db,
          owner.id,
          'billing_expired',
          `Sewa VM ${b.vm_name} sudah habis`,
          `Masa sewa VM ${b.vm_name} sudah berakhir: terminal ditutup dan preview web berhenti. Hubungi admin untuk memperpanjang.`,
        );
      notifyAdmins(
        db,
        'billing_expired',
        'Sewa VM habis',
        `${b.vm_name}${owner ? ` (${owner.email})` : ''}: masa sewa berakhir, terminal client ditutup.`,
      );
    }
  }
}
