import { useQuery } from '@tanstack/react-query';
import { CalendarCheck, Receipt, Wallet } from 'lucide-react';
import { Badge, EmptyState, PageHeader, Skeleton, Table } from '../../components';
import { api } from '../../lib/api';
import { formatDate, formatRupiah } from '../../lib/format';
import {
  previewPolicyText,
  remainingText,
  statusLabel,
  statusTone,
  type BillingMe,
} from './billingApi';

function Stat({
  icon,
  label,
  children,
  hint,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="card p-5">
      <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
        <span aria-hidden="true" className="text-navy">
          {icon}
        </span>
        {label}
      </p>
      <p className="mt-2 text-xl font-semibold text-navy">{children}</p>
      {hint && <p className="mt-1 text-sm text-slate-500">{hint}</p>}
    </div>
  );
}

/** Halaman client: masa sewa, biaya per bulan, dan riwayat pembayaran. Hanya bisa dilihat, diatur admin. */
export function BillingPage() {
  const q = useQuery({
    queryKey: ['billing-me'],
    queryFn: () => api<BillingMe>('/api/billing/me'),
  });
  const b = q.data && q.data.configured ? q.data : null;

  return (
    <div>
      <PageHeader
        icon={<Wallet className="h-5 w-5" />}
        title="Langganan"
        description="Masa sewa, biaya per bulan, dan riwayat pembayaran Anda. Pembayaran dicatat oleh admin."
      />
      {q.isLoading && <Skeleton className="h-32" />}
      {q.error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
          {q.error.message}
        </p>
      )}
      {q.data && !b && (
        <EmptyState
          icon={<Wallet className="h-6 w-6" />}
          title="Data sewa belum diatur"
          description="Admin belum mengisi tanggal mulai dan biaya sewa untuk akun ini. Hubungi admin bila Anda merasa ini keliru."
        />
      )}
      {b && (
        <>
          {b.status !== 'active' && (
            <p
              role="status"
              className={`mb-4 rounded-xl border p-4 text-sm ${b.status === 'expired' ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'}`}
            >
              {b.status === 'expired'
                ? 'Masa sewa Anda sudah berakhir. Hubungi admin untuk memperpanjang; preview web ikut berhenti sesuai pengaturan.'
                : `Masa sewa Anda berakhir ${remainingText(b.daysLeft)}. Hubungi admin untuk memperpanjang.`}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat icon={<CalendarCheck className="h-4 w-4" />} label="Mulai sewa">
              {formatDate(b.startedAt, true)}
            </Stat>
            <Stat icon={<Wallet className="h-4 w-4" />} label="Biaya per bulan">
              {formatRupiah(b.monthlyPrice)}
            </Stat>
            <Stat
              icon={<CalendarCheck className="h-4 w-4" />}
              label="Dibayar sampai"
              hint={remainingText(b.daysLeft)}
            >
              {formatDate(b.paidUntil)}
            </Stat>
            <Stat icon={<Receipt className="h-4 w-4" />} label="Status">
              <Badge tone={statusTone[b.status]} dot>
                {statusLabel[b.status]}
              </Badge>
            </Stat>
          </div>
          <p className="mt-4 text-sm text-slate-600">
            <span className="font-medium text-slate-800">Preview web:</span>{' '}
            {previewPolicyText(b.previewMode, b.previewExtraMonths)}
            {b.previewUntil !== null && ` (berhenti ${formatDate(b.previewUntil)})`}.
          </p>

          <h2 className="mt-8 mb-3 text-base font-semibold text-navy">Riwayat pembayaran</h2>
          <Table
            rows={b.payments}
            rowKey={(p) => p.id}
            emptyMessage="Belum ada pembayaran yang dicatat."
            columns={[
              { header: 'Tanggal bayar', render: (p) => formatDate(p.paidAt) },
              { header: 'Lama', render: (p) => `${p.months} bulan` },
              { header: 'Jumlah', render: (p) => formatRupiah(p.amount) },
              {
                header: 'Periode',
                render: (p) => `${formatDate(p.periodFrom)} - ${formatDate(p.periodTo)}`,
              },
              { header: 'Catatan', render: (p) => p.note || '-' },
            ]}
          />
        </>
      )}
    </div>
  );
}
