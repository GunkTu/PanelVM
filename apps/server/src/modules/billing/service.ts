import type { Ctx } from '../../context.js';
import { notify, notifyAdmins } from '../notifications/service.js';

type Db = Ctx['db'];

export const DAY_MS = 86_400_000;
/** Peringatan "hampir habis" dikirim saat sisa masa sewa sudah selewat batas ini. */
export const WARN_DAYS = 7;

export interface BillingRow {
  user_id: string;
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

export function getBilling(db: Db, userId: string): BillingRow | undefined {
  return db.prepare('SELECT * FROM billing_accounts WHERE user_id = ?').get(userId) as
    BillingRow | undefined;
}

/**
 * Batas akhir preview web milik user: akhir masa sewa ditambah bulan tambahan dari admin.
 * `null` = tidak dibatasi sewa (belum ada data sewa, atau admin menetapkan preview permanen).
 */
export function previewDeadline(db: Db, userId: string): number | null {
  const b = getBilling(db, userId);
  if (!b || b.preview_mode === 'permanent') return null;
  return addMonths(b.paid_until, b.preview_extra_months);
}

/**
 * Kirim notifikasi masa sewa (sekali per tahap): hampir habis, lalu sudah habis. Dipanggil berkala.
 * Pembayaran baru mereset tahap, jadi periode berikutnya diingatkan lagi.
 */
export function sweepBilling(ctx: Ctx, now = Date.now()): void {
  const { db } = ctx;
  const rows = db
    .prepare(
      `SELECT b.*, u.email FROM billing_accounts b JOIN users u ON u.id = b.user_id
       WHERE u.status = 'active' AND u.role = 'client'`,
    )
    .all() as (BillingRow & { email: string })[];
  for (const b of rows) {
    const st = statusOf(b.paid_until, now);
    const stage = st === 'expired' ? 2 : st === 'expiring' ? 1 : 0;
    if (stage <= b.notified_stage) continue;
    db.prepare('UPDATE billing_accounts SET notified_stage = ? WHERE user_id = ?').run(
      stage,
      b.user_id,
    );
    if (stage === 1) {
      const d = daysLeft(b.paid_until, now);
      notify(
        db,
        b.user_id,
        'billing_expiring',
        'Masa sewa hampir habis',
        `Masa sewa Anda berakhir ${d} hari lagi. Hubungi admin untuk memperpanjang agar layanan dan preview web tidak terhenti.`,
      );
      notifyAdmins(
        db,
        'billing_expiring',
        'Sewa client hampir habis',
        `${b.email}: sisa ${d} hari.`,
      );
    } else {
      notify(
        db,
        b.user_id,
        'billing_expired',
        'Masa sewa sudah habis',
        'Masa sewa Anda sudah berakhir. Hubungi admin untuk memperpanjang. Preview web ikut berhenti sesuai pengaturan admin.',
      );
      notifyAdmins(
        db,
        'billing_expired',
        'Sewa client habis',
        `${b.email}: masa sewa sudah berakhir.`,
      );
    }
  }
}
