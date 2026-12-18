import { useQuery } from '@tanstack/react-query';
import { CalendarCheck, Package, Receipt, Server, Wallet } from 'lucide-react';
import { Badge, EmptyState, PageHeader, Skeleton, Table } from '../../components';
import { api } from '../../lib/api';
import { formatDate, formatRupiah } from '../../lib/format';
import {
  previewPolicyText,
  remainingText,
  statusLabel,
  statusTone,
  type BillingView,
  type MyVmBilling,
  type Payment,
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
    <div className="rounded-xl border border-slate-200 p-4">
      <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
        <span aria-hidden="true" className="text-navy">
          {icon}
        </span>
        {label}
      </p>
      <p className="mt-1.5 text-lg font-semibold text-navy">{children}</p>
      {hint && <p className="mt-0.5 text-sm text-slate-500">{hint}</p>}
    </div>
  );
}

function VmBilling({ vmName, b }: { vmName: string; b: BillingView & { payments: Payment[] } }) {
  return (
    <section className="card p-5">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Server aria-hidden="true" className="h-5 w-5 text-navy" />
        <h2 className="text-base font-semibold text-navy">{vmName}</h2>
        <Badge tone={statusTone[b.status]} dot>
          {statusLabel[b.status]}
        </Badge>
      </div>
      {b.status !== 'active' && (
        <p
          role="status"
          className={`mb-4 rounded-xl border p-3 text-sm ${b.status === 'expired' ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'}`}
        >
          {b.status === 'expired'
            ? `Sewa VM ${vmName} sudah berakhir: terminal tidak bisa dibuka dan preview web berhenti. Hubungi admin untuk memperpanjang.`
            : `Sewa VM ${vmName} berakhir ${remainingText(b.daysLeft)}. Hubungi admin untuk memperpanjang agar terminal tidak terputus.`}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat icon={<Package className="h-4 w-4" />} label="Paket">
          {b.planLabel || '-'}
        </Stat>
        <Stat icon={<CalendarCheck className="h-4 w-4" />} label="Mulai sewa">
          {formatDate(b.startedAt, true)}
        </Stat>
        <Stat
          icon={<CalendarCheck className="h-4 w-4" />}
          label="Berlaku sampai"
          hint={remainingText(b.daysLeft)}
        >
          {formatDate(b.paidUntil)}
        </Stat>
        <Stat icon={<Wallet className="h-4 w-4" />} label="Biaya per bulan">
          {b.monthlyPrice > 0 ? formatRupiah(b.monthlyPrice) : '-'}
        </Stat>
      </div>
      <p className="mt-3 text-sm text-slate-600">
        <span className="font-medium text-slate-800">Preview web:</span>{' '}
        {previewPolicyText(b.previewMode, b.previewExtraMonths)}
        {b.previewUntil !== null && ` (berhenti ${formatDate(b.previewUntil)})`}.
      </p>

      <h3 className="mt-5 mb-2 flex items-center gap-2 text-sm font-semibold text-navy">
        <Receipt aria-hidden="true" className="h-4 w-4" />
        Riwayat paket dan pembayaran
      </h3>
      <Table
        rows={b.payments}
        rowKey={(p) => p.id}
        emptyMessage="Belum ada pembayaran yang dicatat."
        columns={[
          { header: 'Tanggal', render: (p) => formatDate(p.paidAt) },
          { header: 'Paket', render: (p) => `${p.label || 'Kustom'} (${p.duration})` },
          { header: 'Jumlah', render: (p) => (p.amount > 0 ? formatRupiah(p.amount) : 'Gratis') },
          {
            header: 'Periode',
            render: (p) => `${formatDate(p.periodFrom)} - ${formatDate(p.periodTo)}`,
          },
          { header: 'Catatan', render: (p) => p.note || '-' },
        ]}
      />
    </section>
  );
}

/** Halaman client: masa sewa SETIAP VM miliknya (tiap VM bisa berbeda). Hanya bisa dilihat, diatur admin. */
export function BillingPage() {
  const q = useQuery({
    queryKey: ['billing-me'],
    queryFn: () => api<{ items: MyVmBilling[] }>('/api/billing/me'),
  });
  const items = q.data?.items ?? [];

  return (
    <div>
      <PageHeader
        icon={<Wallet className="h-5 w-5" />}
        title="Langganan"
        description="Masa sewa tiap VM Anda, paket, dan riwayat pembayaran. Diatur dan dicatat oleh admin. Bila sewa sebuah VM habis, terminal VM itu tidak bisa dipakai."
      />
      {q.isLoading && <Skeleton className="h-40" />}
      {q.error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
          {q.error.message}
        </p>
      )}
      {q.data && items.length === 0 && (
        <EmptyState
          icon={<Server className="h-6 w-6" />}
          title="Belum ada VM"
          description="Akun Anda belum terhubung ke VM mana pun. Hubungi admin."
        />
      )}
      <div className="flex flex-col gap-5">
        {items.map((i) =>
          i.configured ? (
            <VmBilling key={i.vmId} vmName={i.vmName} b={i} />
          ) : (
            <section key={i.vmId} className="card p-5">
              <h2 className="flex items-center gap-2 text-base font-semibold text-navy">
                <Server aria-hidden="true" className="h-5 w-5" />
                {i.vmName}
              </h2>
              <p className="mt-2 text-sm text-slate-600">
                Sewa VM ini belum diatur admin, jadi belum ada masa berlaku. Hubungi admin bila Anda
                merasa ini keliru.
              </p>
            </section>
          ),
        )}
      </div>
    </div>
  );
}
