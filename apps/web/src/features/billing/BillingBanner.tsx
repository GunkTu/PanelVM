import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { formatDate } from '../../lib/format';
import { remainingText, type BillingMe } from './billingApi';

/** Spanduk tipis untuk client saat masa sewa hampir habis atau sudah habis. Tidak tampil bila aman. */
export function BillingBanner() {
  const q = useQuery({
    queryKey: ['billing-me'],
    staleTime: 5 * 60_000,
    queryFn: () => api<BillingMe>('/api/billing/me'),
  });
  const b = q.data;
  if (!b || !b.configured || b.status === 'active') return null;
  const expired = b.status === 'expired';
  return (
    <div
      role="status"
      className={`px-4 py-2 text-center text-sm sm:px-6 ${expired ? 'bg-red-600 text-white' : 'bg-yellow text-navy'}`}
    >
      {expired
        ? `Masa sewa berakhir pada ${formatDate(b.paidUntil)}. `
        : `Masa sewa berakhir ${remainingText(b.daysLeft)} (${formatDate(b.paidUntil)}). `}
      <Link to="/billing" className="font-semibold underline">
        Lihat langganan
      </Link>
    </div>
  );
}
