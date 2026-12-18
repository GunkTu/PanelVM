import type { BadgeTone } from '../../components';

export type BillingStatus = 'active' | 'expiring' | 'expired';

export interface Payment {
  id: string;
  paidAt: number;
  months: number;
  amount: number;
  periodFrom: number;
  periodTo: number;
  note: string;
}

export interface BillingView {
  configured: true;
  startedAt: number;
  monthlyPrice: number;
  paidUntil: number;
  daysLeft: number;
  status: BillingStatus;
  previewMode: 'follow' | 'permanent';
  previewExtraMonths: number;
  /** Batas akhir preview web; null = tidak terikat sewa. */
  previewUntil: number | null;
  note?: string;
  payments?: Payment[];
}

export type BillingMe = BillingView | { configured: false };

export interface AdminBillingRow {
  userId: string;
  email: string;
  userStatus: 'active' | 'suspended';
  // bila belum diatur, hanya `configured: false`
  configured: boolean;
  startedAt?: number;
  monthlyPrice?: number;
  paidUntil?: number;
  daysLeft?: number;
  status?: BillingStatus;
  previewMode?: 'follow' | 'permanent';
  previewExtraMonths?: number;
  previewUntil?: number | null;
  note?: string;
}

export const statusTone: Record<BillingStatus, BadgeTone> = {
  active: 'success',
  expiring: 'warning',
  expired: 'error',
};
export const statusLabel: Record<BillingStatus, string> = {
  active: 'Aktif',
  expiring: 'Hampir habis',
  expired: 'Habis',
};

export const remainingText = (daysLeft: number): string =>
  daysLeft > 0
    ? `${daysLeft} hari lagi`
    : daysLeft === 0
      ? 'berakhir hari ini'
      : `lewat ${-daysLeft} hari`;

export const previewPolicyText = (mode: 'follow' | 'permanent', extraMonths: number): string =>
  mode === 'permanent'
    ? 'Permanen (tidak terikat sewa)'
    : extraMonths > 0
      ? `Ikut sewa + ${extraMonths} bulan`
      : 'Ikut masa sewa';
