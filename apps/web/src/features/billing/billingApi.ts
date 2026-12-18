import type { BadgeTone } from '../../components';

export type BillingStatus = 'active' | 'expiring' | 'expired';

export interface Payment {
  id: string;
  paidAt: number;
  label: string;
  months: number;
  days: number;
  /** Lama dalam teks, mis. "7 hari" atau "1 bulan". */
  duration: string;
  amount: number;
  periodFrom: number;
  periodTo: number;
  note: string;
}

export interface BillingView {
  configured: true;
  planLabel: string;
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
}

/** Sewa satu VM milik client (bila belum diatur admin: hanya `configured: false`). */
export type MyVmBilling = { vmId: string; vmName: string } & (
  (BillingView & { payments: Payment[] }) | { configured: false }
);

export interface AdminBillingRow {
  vmId: string;
  vmName: string;
  ownerId: string | null;
  ownerEmail: string | null;
  ownerStatus: 'active' | 'suspended' | null;
  configured: boolean;
  planLabel?: string;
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

export interface Profile {
  id: number;
  name: string;
  months: number;
  days: number;
  duration: string;
  price: number;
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
