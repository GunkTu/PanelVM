import type { Ctx } from '../../context.js';

export interface SiteQuota {
  used: number;
  max: number;
}

/**
 * Kuota situs web seorang client: `used` dihitung dari semua situs di semua VM miliknya, `max` dari "Batas situs"
 * di Kelola Pengguna. null bila akun tidak ditemukan. Admin tidak dibatasi, jadi pemanggil hanya memakainya untuk client.
 */
export function siteQuota(db: Ctx['db'], userId: string): SiteQuota | null {
  const lim = db.prepare('SELECT max_sites AS m FROM users WHERE id = ?').get(userId) as
    { m: number } | undefined;
  if (!lim) return null;
  const used = (
    db
      .prepare(
        'SELECT COUNT(*) AS c FROM sites s JOIN vm_access a ON a.vm_id = s.vm_id WHERE a.user_id = ?',
      )
      .get(userId) as { c: number }
  ).c;
  return { used, max: lim.m };
}

export const siteQuotaFull = (q: SiteQuota | null): q is SiteQuota => !!q && q.used >= q.max;

export const siteLimitMessage = (q: SiteQuota): string =>
  `Batas situs web akun Anda tercapai (${q.used} dari ${q.max}). Hapus situs yang tidak dipakai, atau minta admin menaikkan batasnya.`;
