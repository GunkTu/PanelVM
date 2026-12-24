import { Search, X } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { Skeleton } from './Skeleton';

export interface Column<T> {
  header: string;
  render: (row: T) => ReactNode;
  /** Rata teks sel. Kolom aksi sebaiknya `right`. */
  align?: 'left' | 'center' | 'right';
  /** Sel tidak dibungkus dan kolom dipepatkan seperti isinya (cocok untuk kolom aksi dan angka). */
  shrink?: boolean;
}

export interface TableProps<T> {
  columns: Column<T>[];
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  loading?: boolean;
  /** Pesan saat data kosong; sebaiknya menyebut langkah berikutnya. */
  emptyMessage: string;
  error?: string;
  /** Pesan saat filter/pencarian tidak menemukan apa pun (data sebenarnya ada). Bawaan: pesan umum. */
  noMatchMessage?: string;
  /** Beri tahu bahwa `rows` sudah disaring; pesan kosong memakai `noMatchMessage`. */
  filtered?: boolean;
}

const alignClass = { left: 'text-left', center: 'text-center', right: 'text-right' } as const;

export function Table<T>({
  columns,
  rows,
  rowKey,
  loading,
  emptyMessage,
  error,
  noMatchMessage = 'Tidak ada yang cocok dengan pencarian atau filter ini. Ubah kata kunci atau pilih "Semua".',
  filtered = false,
}: TableProps<T>) {
  if (error) {
    return (
      <p
        role="alert"
        className="rounded-(--radius-card) border border-red-200 bg-red-50 p-4 text-sm text-red-900"
      >
        {error}
      </p>
    );
  }
  const cell = (c: Column<T>) =>
    `${alignClass[c.align ?? 'left']} ${c.shrink ? 'w-px whitespace-nowrap' : ''}`;
  return (
    <div className="overflow-x-auto rounded-(--radius-card) border border-slate-200/80 bg-surface shadow-(--shadow-card)">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-200 bg-slate-50/80 text-[0.7rem] tracking-wider text-slate-500 uppercase">
          <tr>
            {columns.map((c) => (
              <th key={c.header} scope="col" className={`px-4 py-2.5 font-semibold ${cell(c)}`}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {loading ? (
            Array.from({ length: 3 }, (_, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.header} className="px-4 py-3">
                    <Skeleton />
                  </td>
                ))}
              </tr>
            ))
          ) : rows && rows.length > 0 ? (
            rows.map((row) => (
              <tr key={rowKey(row)} className="transition-colors hover:bg-slate-50/70">
                {columns.map((c) => (
                  <td key={c.header} className={`px-4 py-2.5 align-middle ${cell(c)}`}>
                    {c.render(row)}
                  </td>
                ))}
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={columns.length} className="px-4 py-12 text-center text-slate-500">
                {filtered ? noMatchMessage : emptyMessage}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Kotak pencarian untuk bilah di atas tabel. Label aksesibel wajib. */
export function SearchInput({
  value,
  onChange,
  label,
  placeholder,
  className = '',
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  placeholder?: string;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={`relative w-full max-w-xs ${className}`}>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
      />
      <input
        id={id}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder ?? label}
        autoComplete="off"
        className="h-9 w-full [appearance:none] pr-8 pl-9 [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          aria-label="Hapus pencarian"
          onClick={() => onChange('')}
          className="absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-ink"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * Bilah di atas tabel: pencarian dan filter di kiri, jumlah hasil dan aksi tambahan di kanan.
 * Pemanggil yang menyaring `rows`; komponen ini hanya tata letaknya.
 */
export function TableToolbar({
  children,
  summary,
  actions,
}: {
  children: ReactNode;
  /** Mis. "3 dari 12 pengguna". Dibacakan pembaca layar saat berubah. */
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {children}
      <div className="ml-auto flex items-center gap-3">
        {summary && (
          <p role="status" className="text-xs text-slate-500">
            {summary}
          </p>
        )}
        {actions}
      </div>
    </div>
  );
}
