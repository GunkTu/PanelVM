import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Package, SlidersHorizontal, Wallet } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  Modal,
  PageHeader,
  selectClass,
  RowActions,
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
  type Profile,
} from '../billing/billingApi';

type Detail = Partial<BillingView> & { vmId: string; vmName: string; payments: Payment[] };

const toInt = (v: string): number => (/^\d{1,10}$/.test(v) ? Number(v) : NaN);
const digits = (v: string) => v.replace(/\D/g, '');

/**
 * Admin: sewa PER VM. Terapkan paket (TRIAL, 1 BULAN, 2 BULAN, atau kustom), atur kebijakan preview,
 * lihat riwayat, dan kelola daftar paket. Sewa habis = client tidak bisa memakai terminal VM itu.
 */
export function AdminBillingPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({
    queryKey: ['admin-billing'],
    queryFn: () => api<{ items: AdminBillingRow[] }>('/api/admin/billing'),
  });
  const profiles = useQuery({
    queryKey: ['admin-billing-profiles'],
    queryFn: () => api<{ items: Profile[] }>('/api/admin/billing/profiles'),
  });
  const [applyFor, setApplyFor] = useState<AdminBillingRow | null>(null);
  const [setupFor, setSetupFor] = useState<AdminBillingRow | null>(null);
  const [historyFor, setHistoryFor] = useState<AdminBillingRow | null>(null);
  const [managing, setManaging] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-billing'] });

  return (
    <div>
      <PageHeader
        icon={<Wallet className="h-5 w-5" />}
        title="Sewa & Tagihan"
        description="Sewa diatur per VM, bukan per client: tiap VM punya paket dan masa berlaku sendiri. Saat sewa sebuah VM habis, client tidak bisa membuka terminal VM itu dan sesi terminalnya diputus."
        actions={
          <Button
            variant="secondary"
            icon={<Package className="h-4 w-4" />}
            onClick={() => setManaging(true)}
          >
            Kelola paket
          </Button>
        }
      />
      <Table
        rows={list.data?.items}
        loading={list.isLoading}
        error={list.error?.message}
        rowKey={(r) => r.vmId}
        emptyMessage="Belum ada VM. Daftarkan VM dulu di menu Kelola VM, lalu atur sewanya di sini."
        columns={[
          {
            header: 'VM',
            render: (r) => (
              <div>
                <span className="font-medium">{r.vmName}</span>
                <p className="text-xs text-slate-500">
                  {r.ownerEmail ?? 'Belum ditetapkan ke client'}
                  {r.ownerStatus === 'suspended' && (
                    <span className="ml-2 align-middle">
                      <Badge tone="neutral">Suspend</Badge>
                    </span>
                  )}
                </p>
              </div>
            ),
          },
          {
            header: 'Paket',
            render: (r) =>
              r.configured ? (
                <div>
                  <span>{r.planLabel || '-'}</span>
                  <p className="text-xs text-slate-500">mulai {formatDate(r.startedAt!, true)}</p>
                </div>
              ) : (
                <span className="text-slate-400">Belum diatur</span>
              ),
          },
          {
            header: 'Berlaku sampai',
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
            align: 'right',
            shrink: true,
            render: (r) => (
              <RowActions
                label={r.vmName}
                primary={
                  <Button size="sm" variant="secondary" onClick={() => setApplyFor(r)}>
                    {r.configured ? 'Perpanjang' : 'Terapkan paket'}
                  </Button>
                }
                items={[
                  {
                    key: 'setup',
                    label: 'Atur sewa',
                    icon: <SlidersHorizontal />,
                    hidden: !r.configured,
                    onSelect: () => setSetupFor(r),
                  },
                  {
                    key: 'history',
                    label: 'Riwayat pembayaran',
                    icon: <History />,
                    hidden: !r.configured,
                    onSelect: () => setHistoryFor(r),
                  },
                ]}
              />
            ),
          },
        ]}
      />

      {applyFor && (
        <ApplyDialog
          key={applyFor.vmId}
          row={applyFor}
          profiles={profiles.data?.items ?? []}
          onClose={() => setApplyFor(null)}
          onSaved={async () => {
            setApplyFor(null);
            await refresh();
            toast.show('success', 'Paket diterapkan dan masa sewa VM diperpanjang.');
          }}
        />
      )}
      {setupFor && (
        <SetupDialog
          key={setupFor.vmId}
          row={setupFor}
          onClose={() => setSetupFor(null)}
          onSaved={async () => {
            setSetupFor(null);
            await refresh();
            toast.show('success', 'Pengaturan sewa disimpan.');
          }}
        />
      )}
      {historyFor && (
        <HistoryDialog
          key={historyFor.vmId}
          row={historyFor}
          onClose={() => setHistoryFor(null)}
          onChanged={refresh}
        />
      )}
      {managing && (
        <ProfilesDialog profiles={profiles.data?.items ?? []} onClose={() => setManaging(false)} />
      )}
    </div>
  );
}

function ApplyDialog({
  row,
  profiles,
  onClose,
  onSaved,
}: {
  row: AdminBillingRow;
  profiles: Profile[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const isNew = !row.configured;
  // 'custom' atau id paket (string)
  const [choice, setChoice] = useState<string>(() =>
    profiles[0] ? String(profiles[0].id) : 'custom',
  );
  const [months, setMonths] = useState('1');
  const [days, setDays] = useState('0');
  const [amount, setAmount] = useState<string | null>(null);
  const [paidAt, setPaidAt] = useState(() => toDateInput(Date.now()));
  const [note, setNote] = useState('');
  const [monthly, setMonthly] = useState('');
  const [mode, setMode] = useState<'follow' | 'permanent'>('follow');
  const [extra, setExtra] = useState('0');

  const profile = profiles.find((p) => String(p.id) === choice) ?? null;
  const monthsN = profile ? profile.months : toInt(months);
  const daysN = profile ? profile.days : toInt(days);
  const monthlyN = monthly === '' ? 0 : toInt(monthly);
  const defaultAmount = profile
    ? profile.price
    : Number.isNaN(monthsN)
      ? 0
      : monthsN * (isNew ? monthlyN || 0 : (row.monthlyPrice ?? 0));
  const amountN = amount === null ? defaultAmount : toInt(amount);
  const extraN = toInt(extra);
  const valid =
    !!paidAt &&
    !Number.isNaN(monthsN) &&
    !Number.isNaN(daysN) &&
    monthsN <= 60 &&
    daysN <= 366 &&
    monthsN + daysN > 0 &&
    !Number.isNaN(amountN) &&
    (!isNew ||
      (!Number.isNaN(monthlyN) &&
        (mode === 'permanent' || (!Number.isNaN(extraN) && extraN <= 120))));

  const save = useMutation({
    mutationFn: () =>
      api(`/api/admin/billing/vms/${row.vmId}/periods`, {
        method: 'POST',
        body: {
          ...(profile ? { profileId: profile.id } : { months: monthsN, days: daysN }),
          amount: amountN,
          paidAt,
          note,
          ...(isNew
            ? {
                monthlyPrice: monthlyN,
                previewMode: mode,
                previewExtraMonths: mode === 'follow' ? extraN : 0,
              }
            : {}),
        },
      }),
    onSuccess: onSaved,
    onError: (e: Error) => toast.show('error', e.message),
  });

  return (
    <Modal
      open
      wide
      title={`${isNew ? 'Terapkan paket' : 'Perpanjang sewa'}: ${row.vmName}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
            Terapkan
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!isNew && (
          <p className="text-sm text-slate-600">
            Sewa saat ini sampai <strong>{formatDate(row.paidUntil!)}</strong> (
            {remainingText(row.daysLeft!)}). Paket baru menyambung dari tanggal itu, atau dari hari
            ini bila sudah habis. Setelah diperpanjang, client bisa memakai terminal lagi.
          </p>
        )}
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-slate-700">Paket</legend>
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Paket">
            {[
              ...profiles.map((p) => ({
                key: String(p.id),
                title: p.name,
                sub: `${p.duration}${p.price > 0 ? ` · ${formatRupiah(p.price)}` : ' · gratis'}`,
              })),
              { key: 'custom', title: 'Kustom', sub: 'Atur bulan dan hari sendiri' },
            ].map((o) => (
              <button
                key={o.key}
                type="button"
                role="radio"
                aria-checked={choice === o.key}
                onClick={() => {
                  setChoice(o.key);
                  setAmount(null);
                }}
                className={`rounded-xl border px-3 py-2 text-left transition-colors ${
                  choice === o.key
                    ? 'border-navy bg-navy/5'
                    : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <span className="block text-sm font-semibold text-ink">{o.title}</span>
                <span className="block text-xs text-slate-500">{o.sub}</span>
              </button>
            ))}
          </div>
        </fieldset>
        {!profile && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Bulan"
              inputMode="numeric"
              value={months}
              onChange={(e) => setMonths(digits(e.target.value))}
            />
            <Input
              label="Hari tambahan"
              inputMode="numeric"
              value={days}
              onChange={(e) => setDays(digits(e.target.value))}
              hint="Mis. 14 hari untuk trial singkat. Bulan + hari minimal 1."
            />
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label="Jumlah dibayar (Rp)"
            inputMode="numeric"
            value={amount ?? String(defaultAmount)}
            onChange={(e) => setAmount(digits(e.target.value))}
            hint={`Bawaan: ${formatRupiah(defaultAmount)}. Ubah bila ada diskon; 0 = gratis.`}
          />
          <Input
            label="Tanggal bayar"
            type="date"
            value={paidAt}
            onChange={(e) => setPaidAt(e.target.value)}
          />
        </div>
        {isNew && (
          <div className="grid gap-3 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
            <Input
              label="Biaya per bulan (Rp, opsional)"
              inputMode="numeric"
              value={monthly}
              onChange={(e) => setMonthly(digits(e.target.value))}
              hint="Ditampilkan ke client; dipakai sebagai bawaan paket kustom."
            />
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ap-mode" className="text-sm font-medium text-slate-700">
                Preview web
              </label>
              <select
                id="ap-mode"
                className={selectClass}
                value={mode}
                onChange={(e) => setMode(e.target.value as 'follow' | 'permanent')}
              >
                <option value="follow">Ikut masa sewa</option>
                <option value="permanent">Permanen</option>
              </select>
              {mode === 'follow' && (
                <Input
                  label="Bulan tambahan setelah sewa habis"
                  inputMode="numeric"
                  value={extra}
                  onChange={(e) => setExtra(digits(e.target.value))}
                />
              )}
            </div>
          </div>
        )}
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
  const [startedAt, setStartedAt] = useState(() => toDateInput(row.startedAt ?? Date.now()));
  const [price, setPrice] = useState(String(row.monthlyPrice ?? 0));
  const [mode, setMode] = useState<'follow' | 'permanent'>(row.previewMode ?? 'follow');
  const [extra, setExtra] = useState(String(row.previewExtraMonths ?? 0));
  const [note, setNote] = useState(row.note ?? '');
  const priceN = toInt(price);
  const extraN = toInt(extra);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(startedAt) &&
    !Number.isNaN(priceN) &&
    (mode === 'permanent' || (!Number.isNaN(extraN) && extraN <= 120));

  const save = useMutation({
    mutationFn: () =>
      api(`/api/admin/billing/vms/${row.vmId}`, {
        method: 'PUT',
        body: {
          startedAt,
          monthlyPrice: priceN,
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
      title={`Atur sewa: ${row.vmName}`}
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
        <p className="text-sm text-slate-600">
          Masa berlaku tidak berubah di sini; ubah lewat <strong>Perpanjang</strong>.
        </p>
        <Input
          label="Tanggal mulai sewa"
          type="date"
          value={startedAt}
          onChange={(e) => setStartedAt(e.target.value)}
        />
        <Input
          label="Biaya per bulan (Rp)"
          inputMode="numeric"
          value={price}
          onChange={(e) => setPrice(digits(e.target.value))}
          hint={!Number.isNaN(priceN) ? formatRupiah(priceN) : undefined}
        />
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
            onChange={(e) => setExtra(digits(e.target.value))}
            hint="0 = preview berhenti tepat saat sewa habis. Mis. 2 = masih hidup 2 bulan setelahnya."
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
    queryKey: ['admin-billing', row.vmId],
    queryFn: () => api<Detail>(`/api/admin/billing/vms/${row.vmId}`),
  });
  const void_ = useMutation({
    mutationFn: (p: Payment) =>
      api(`/api/admin/billing/vms/${row.vmId}/payments/${p.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setVoiding(null);
      toast.show('success', 'Dibatalkan dan masa sewa VM dikembalikan.');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['admin-billing', row.vmId] }),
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
      title={`Riwayat: ${row.vmName}`}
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
          { header: 'Tanggal', render: (p) => formatDate(p.paidAt) },
          { header: 'Paket', render: (p) => `${p.label || 'Kustom'} (${p.duration})` },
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
                <Button size="sm" variant="danger-ghost" onClick={() => setVoiding(p)}>
                  Batalkan
                </Button>
              ) : null,
          },
        ]}
      />
      <ConfirmDialog
        open={!!voiding}
        title="Batalkan entri terakhir?"
        message="Entri ini dihapus dari riwayat dan masa sewa VM dikembalikan seperti sebelum entri itu. Bila hasilnya sudah lewat, terminal client langsung terkunci. Gunakan hanya bila salah catat."
        confirmLabel="Batalkan entri"
        loading={void_.isPending}
        onConfirm={() => voiding && void_.mutate(voiding)}
        onCancel={() => setVoiding(null)}
      />
    </Modal>
  );
}

function ProfilesDialog({ profiles, onClose }: { profiles: Profile[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Profile | null>(null);
  const [name, setName] = useState('');
  const [months, setMonths] = useState('1');
  const [days, setDays] = useState('0');
  const [price, setPrice] = useState('0');
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-billing-profiles'] });

  const start = (p: Profile | 'new') => {
    setEditing(p);
    setName(p === 'new' ? '' : p.name);
    setMonths(p === 'new' ? '1' : String(p.months));
    setDays(p === 'new' ? '0' : String(p.days));
    setPrice(p === 'new' ? '0' : String(p.price));
  };
  const monthsN = toInt(months);
  const daysN = toInt(days);
  const priceN = toInt(price);
  const valid =
    name.trim().length > 0 &&
    !Number.isNaN(monthsN) &&
    !Number.isNaN(daysN) &&
    !Number.isNaN(priceN) &&
    monthsN <= 60 &&
    daysN <= 366 &&
    monthsN + daysN > 0;

  const save = useMutation({
    mutationFn: () =>
      editing === 'new' || editing === null
        ? api('/api/admin/billing/profiles', {
            method: 'POST',
            body: { name: name.trim(), months: monthsN, days: daysN, price: priceN },
          })
        : api(`/api/admin/billing/profiles/${editing.id}`, {
            method: 'PUT',
            body: { name: name.trim(), months: monthsN, days: daysN, price: priceN },
          }),
    onSuccess: async () => {
      setEditing(null);
      await refresh();
      toast.show('success', 'Paket disimpan.');
    },
    onError: (e: Error) => toast.show('error', e.message),
  });
  const remove = useMutation({
    mutationFn: (p: Profile) => api(`/api/admin/billing/profiles/${p.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setDeleting(null);
      await refresh();
      toast.show('success', 'Paket dihapus. Riwayat sewa yang sudah ada tidak berubah.');
    },
    onError: (e: Error) => {
      setDeleting(null);
      toast.show('error', e.message);
    },
  });

  return (
    <Modal
      open
      wide
      title="Kelola paket sewa"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Tutup
          </Button>
          {editing === null && <Button onClick={() => start('new')}>Tambah paket</Button>}
        </>
      }
    >
      {editing !== null ? (
        <div className="flex flex-col gap-3">
          <Input
            label="Nama paket"
            maxLength={30}
            placeholder="mis. 3 BULAN"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="grid gap-3 sm:grid-cols-3">
            <Input
              label="Bulan"
              inputMode="numeric"
              value={months}
              onChange={(e) => setMonths(digits(e.target.value))}
            />
            <Input
              label="Hari"
              inputMode="numeric"
              value={days}
              onChange={(e) => setDays(digits(e.target.value))}
              hint="Trial 7 hari: bulan 0, hari 7."
            />
            <Input
              label="Harga (Rp)"
              inputMode="numeric"
              value={price}
              onChange={(e) => setPrice(digits(e.target.value))}
              hint={
                !Number.isNaN(priceN) ? (priceN > 0 ? formatRupiah(priceN) : 'Gratis') : undefined
              }
            />
          </div>
          <div className="flex gap-2">
            <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
              Simpan paket
            </Button>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              Batal
            </Button>
          </div>
        </div>
      ) : (
        <Table
          rows={profiles}
          rowKey={(p) => String(p.id)}
          emptyMessage="Belum ada paket. Tambahkan, atau pakai paket kustom saat memperpanjang."
          columns={[
            { header: 'Paket', render: (p) => <span className="font-medium">{p.name}</span> },
            { header: 'Lama', render: (p) => p.duration },
            { header: 'Harga', render: (p) => (p.price > 0 ? formatRupiah(p.price) : 'Gratis') },
            {
              header: '',
              render: (p) => (
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => start(p)}>
                    Ubah
                  </Button>
                  <Button size="sm" variant="danger-ghost" onClick={() => setDeleting(p)}>
                    Hapus
                  </Button>
                </div>
              ),
            },
          ]}
        />
      )}
      <ConfirmDialog
        open={!!deleting}
        title={`Hapus paket ${deleting?.name ?? ''}?`}
        message="Paket hilang dari daftar pilihan. Riwayat sewa VM yang sudah memakainya tidak berubah."
        confirmLabel="Hapus paket"
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </Modal>
  );
}
