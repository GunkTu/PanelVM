import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { formatDate } from '../../lib/format';
import { remainingText, type MyVmBilling } from './billingApi';

/** Spanduk tipis untuk client saat sewa sebuah VM hampir habis atau sudah habis. Tidak tampil bila semua aman. */
export function BillingBanner() {
  const q = useQuery({
    queryKey: ['billing-me'],
    staleTime: 5 * 60_000,
    queryFn: () => api<{ items: MyVmBilling[] }>('/api/billing/me'),
  });
  const alerts = (q.data?.items ?? []).flatMap((i) =>
    i.configured && i.status !== 'active' ? [i] : [],
  );
  if (alerts.length === 0) return null;
  const expired = alerts.filter((i) => i.status === 'expired');
  const worst = expired.length > 0 ? expired : alerts;
  const first = worst[0]!;
  const others = worst.length - 1;
  return (
    <div
      role="status"
      className={`px-4 py-2 text-center text-sm sm:px-6 ${expired.length > 0 ? 'bg-error text-white' : 'bg-yellow text-navy-dark'}`}
    >
      {first.status === 'expired'
        ? `Sewa VM ${first.vmName} berakhir pada ${formatDate(first.paidUntil)}: terminal tidak bisa dipakai. `
        : `Sewa VM ${first.vmName} berakhir ${remainingText(first.daysLeft)} (${formatDate(first.paidUntil)}). `}
      {others > 0 && `(+${others} VM lain) `}
      <Link to="/billing" className="font-semibold underline">
        Lihat langganan
      </Link>
    </div>
  );
}
