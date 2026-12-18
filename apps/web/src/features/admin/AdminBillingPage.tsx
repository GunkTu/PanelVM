import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  Modal,
  PageHeader,
  selectClass,
  Table,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { formatDate, formatRupiah, toDateInput } from '../../lib/format';
import {
  previewPolicyText,
  remainingText,
  statusLabel,
  statusTone,
  type AdminBillingRow,
  type BillingView,
  type Payment,
} from '../billing/billingApi';

type Detail = Partial<BillingView> & { userId: string; email: string; payments: Payment[] };

const toInt = (v: string): number => (/^\d{1,10}$/.test(v) ? Number(v) : NaN);

/** Admin: atur sewa tiap client (mulai, biaya, kebijakan preview), catat pembayaran, dan lihat riwayat. */
export function AdminBillingPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({
    queryKey: ['admin-billing'],
    queryFn: () => api<{ items: AdminBillingRow[] }>('/api/admin/billing'),
  });
  const [setupFor, setSetupFor] = useState<AdminBillingRow | null>(null);
  const [payFor, setPayFor] = useState<AdminBillingRow | null>(null);
  const [historyFor, setHistoryFor] = useState<AdminBillingRow | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-billing'] });

  return (
    <div>
      <PageHeader
        icon={<Wallet className="h-5 w-5" />}
        title="Sewa & Tagihan"
        description="Atur tanggal mulai dan biaya sewa tiap client, catat pembayaran yang diterima (tunai atau transfer), dan tentukan apakah preview web ikut masa sewa."
      />
      <Table
        rows={list.data?.items}
        loading={list.isLoading}
        error={list.error?.message}
        rowKey={(r) => r.userId}
        emptyMessage="Belum ada client. Buat akun client dulu di menu Kelola Pengguna, lalu atur sewanya di sini."
        columns={[
          {
            header: 'Client',
            render: (r) => (
              <div>
                <span className="font-medium">{r.email}</span>
                {r.userStatus === 'suspended' && (
                  <span className="ml-2">
                    <Badge tone="neutral">Suspend</Badge>
                  </span>
                )}
              </div>
            ),
          },
          {
            header: 'Sewa',
            render: (r) =>
              r.configured ? (
                <div>
                  <span>{formatRupiah(r.monthlyPrice!)}/bulan</span>
                  <p className="text-xs text-slate-500">mulai {formatDate(r.startedAt!, true)}</p>
                </div>
              ) : (
                <span className="text-slate-400">Belum diatur</span>
              ),
          },
          {
            header: 'Dibayar sampai',
            render: (r) =>
              r.configured ? (
                <div>
                  <span>{formatDate(r.paidUntil!)}</span>
                  <p className="text-xs text-slate-500">{remainingText(r.daysLeft!)}</p>
                </div>
              ) : (
                '-'
              ),
          },
          {
            header: 'Status',
            render: (r) =>
              r.configured ? (
                <Badge tone={statusTone[r.status!]} dot>
                  {statusLabel[r.status!]}
                </Badge>
              ) : (
                '-'
              ),
          },
          {
            header: 'Preview web',
            render: (r) =>
              r.configured ? previewPolicyText(r.previewMode!, r.previewExtraMonths!) : '-',
          },
          {
            header: 'Aksi',
            render: (r) => (
              <div className="flex flex-wrap gap-1">
                {r.configured && (
                  <Button size="sm" onClick={() => setPayFor(r)}>
                    Catat bayar
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setSetupFor(r)}>
                  {r.configured ? 'Atur' : 'Atur sewa'}
                </Button>
                {r.configured && (
                  <Button size="sm" variant="ghost" onClick={() => setHistoryFor(r)}>
                    Riwayat
                  </Button>
                )}
              </div>
            ),
          },
        ]}
      />

      {setupFor && (
        <SetupDialog
          key={setupFor.userId}
          row={setupFor}
          onClose={() => setSetupFor(null)}
          onSaved={async () => {
            setSetupFor(null);
            await refresh();
            toast.show('success', 'Data sewa disimpan.');
          }}
        />
      )}
      {payFor && (
        <PaymentDialog
          key={payFor.userId}
          row={payFor}
          onClose={() => setPayFor(null)}
          onSaved={async () => {
            setPayFor(null);
            await refresh();
            toast.show('success', 'Pembayaran dicatat dan masa sewa diperpanjang.');
          }}
        />
      )}
      {historyFor && (
        <HistoryDialog
          key={historyFor.userId}
          row={historyFor}
          onClose={() => setHistoryFor(null)}
          onChanged={refresh}
        />
      )}
    </div>
  );
}

function SetupDialog({
  row,
  onClose,
  onSaved,
}: {
  row: AdminBillingRow;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const isNew = !row.configured;
  const [startedAt, setStartedAt] = useState(() => toDateInput(row.startedAt ?? Date.now()));
  const [price, setPrice] = useState(String(row.monthlyPrice ?? ''));
  const [months, setMonths] = useState('1');
  const [mode, setMode] = useState<'follow' | 'permanent'>(row.previewMode ?? 'follow');
  const [extra, setExtra] = useState(String(row.previewExtraMonths ?? 0));
  const [note, setNote] = useState(row.note ?? '');

  const priceN = toInt(price);
  const monthsN = toInt(months);
  const extraN = toInt(extra);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(startedAt) &&
    !Number.isNaN(priceN) &&
    (!isNew || (!Number.isNaN(monthsN) && monthsN <= 60)) &&
    (mode === 'permanent' || (!Number.isNaN(extraN) && extraN <= 120));

  const save = useMutation({
    mutationFn: () =>
      api(`/api/admin/billing/${row.userId}`, {
        method: 'PUT',
        body: {
          startedAt,
          monthlyPrice: priceN,
          ...(isNew ? { months: monthsN } : {}),
          previewMode: mode,
          previewExtraMonths: mode === 'follow' ? extraN : 0,
          note,
        },
      }),
    onSuccess: onSaved,
    onError: (e: Error) => toast.show('error', e.message),
  });

  return (
    <Modal
      open
      title={`${isNew ? 'Atur sewa' : 'Ubah sewa'}: ${row.email}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
            Simpan
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Input
          label="Tanggal mulai sewa"
          type="date"
          value={startedAt}
          onChange={(e) => setStartedAt(e.target.value)}
        />
        <Input
          label="Biaya per bulan (Rp)"
          inputMode="numeric"
          placeholder="50000"
          value={price}
          onChange={(e) => setPrice(e.target.value.replace(/\D/g, ''))}
          hint={!Number.isNaN(priceN) ? formatRupiah(priceN) : undefined}
        />
        {isNew && (
          <Input
            label="Bulan yang sudah dibayar"
            inputMode="numeric"
            value={months}
            onChange={(e) => setMonths(e.target.value.replace(/\D/g, ''))}
            hint="Dihitung dari tanggal mulai, dan dicatat sebagai pembayaran awal. Isi 0 bila belum bayar."
          />
        )}
        <div className="flex flex-col gap-1.5">
          <label htmlFor="pv-mode" className="text-sm font-medium text-slate-700">
            Preview web
          </label>
          <select
            id="pv-mode"
            className={selectClass}
            value={mode}
            onChange={(e) => setMode(e.target.value as 'follow' | 'permanent')}
          >
            <option value="follow">Ikut masa sewa (berhenti saat sewa habis)</option>
            <option value="permanent">Permanen (tidak terikat sewa)</option>
          </select>
        </div>
        {mode === 'follow' && (
          <Input
            label="Bulan tambahan preview setelah sewa habis"
            inputMode="numeric"
            value={extra}
            onChange={(e) => setExtra(e.target.value.replace(/\D/g, ''))}
            hint="0 = preview berhenti tepat saat sewa habis. Mis. 2 = preview masih hidup 2 bulan setelahnya."
          />
        )}
        <Input
          label="Catatan internal (tidak terlihat client)"
          maxLength={200}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
    </Modal>
  );
}

function PaymentDialog({
  row,
  onClose,
  onSaved,
}: {
  row: AdminBillingRow;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [months, setMonths] = useState('1');
  const [amount, setAmount] = useState<string | null>(null); // null = ikut biaya x bulan
  const [paidAt, setPaidAt] = useState(() => toDateInput(Date.now()));
  const [note, setNote] = useState('');
  const monthsN = toInt(months);
  const defaultAmount = Number.isNaN(monthsN) ? 0 : monthsN * (row.monthlyPrice ?? 0);
  const amountN = amount === null ? defaultAmount : toInt(amount);
  const valid =
    !Number.isNaN(monthsN) && monthsN >= 1 && monthsN <= 60 && !Number.isNaN(amountN) && !!paidAt;

  const save = useMutation({
    mutationFn: () =>
      api(`/api/admin/billing/${row.userId}/payments`, {
        method: 'POST',
        body: { months: monthsN, amount: amountN, paidAt, note },
      }),
    onSuccess: onSaved,
    onError: (e: Error) => toast.show('error', e.message),
  });

  return (
    <Modal
      open
      title={`Catat pembayaran: ${row.email}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
            Simpan pembayaran
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-slate-600">
          Sewa saat ini sampai <strong>{formatDate(row.paidUntil!)}</strong> (
          {remainingText(row.daysLeft!)}
          ). Pembayaran menyambung dari tanggal itu, atau dari hari ini bila sudah habis.
        </p>
        <Input
          label="Lama (bulan)"
          inputMode="numeric"
          value={months}
          onChange={(e) => {
            setMonths(e.target.value.replace(/\D/g, ''));
          }}
        />
        <Input
          label="Jumlah dibayar (Rp)"
          inputMode="numeric"
          value={amount ?? String(defaultAmount)}
          onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))}
          hint={`Bawaan: ${formatRupiah(defaultAmount)} (${monthsN || 0} x ${formatRupiah(row.monthlyPrice ?? 0)}). Ubah bila ada diskon.`}
        />
        <Input
          label="Tanggal bayar"
          type="date"
          value={paidAt}
          onChange={(e) => setPaidAt(e.target.value)}
        />
        <Input
          label="Catatan (terlihat client)"
          maxLength={200}
          placeholder="mis. transfer BCA"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
    </Modal>
  );
}

function HistoryDialog({
  row,
  onClose,
  onChanged,
}: {
  row: AdminBillingRow;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [voiding, setVoiding] = useState<Payment | null>(null);
  const detail = useQuery({
    queryKey: ['admin-billing', row.userId],
    queryFn: () => api<Detail>(`/api/admin/billing/${row.userId}`),
  });
  const void_ = useMutation({
    mutationFn: (p: Payment) =>
      api(`/api/admin/billing/${row.userId}/payments/${p.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setVoiding(null);
      toast.show('success', 'Pembayaran dibatalkan dan masa sewa dikembalikan.');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['admin-billing', row.userId] }),
        onChanged(),
      ]);
    },
    onError: (e: Error) => {
      setVoiding(null);
      toast.show('error', e.message);
    },
  });
  const payments = detail.data?.payments ?? [];

  return (
    <Modal
      open
      wide
      title={`Riwayat pembayaran: ${row.email}`}
      onClose={onClose}
      footer={
        <Button variant="ghost" onClick={onClose}>
          Tutup
        </Button>
      }
    >
      <Table
        rows={payments}
        loading={detail.isLoading}
        error={detail.error?.message}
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
          {
            header: '',
            render: (p) =>
              p.id === payments[0]?.id ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="!text-error"
                  onClick={() => setVoiding(p)}
                >
                  Batalkan
                </Button>
              ) : null,
          },
        ]}
      />
      <ConfirmDialog
        open={!!voiding}
        title="Batalkan pembayaran terakhir?"
        message="Pembayaran ini dihapus dari riwayat dan masa sewa client dikembalikan seperti sebelum pembayaran itu. Gunakan hanya bila salah catat."
        confirmLabel="Batalkan pembayaran"
        loading={void_.isPending}
        onConfirm={() => voiding && void_.mutate(voiding)}
        onCancel={() => setVoiding(null)}
      />
    </Modal>
  );
}
