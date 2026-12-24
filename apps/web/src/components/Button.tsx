import type { ComponentProps, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

/**
 * Tingkat tombol (satu halaman sebaiknya hanya punya satu `primary`):
 * - primary: aksi utama (kuning, teks biru tua)
 * - secondary: aksi penting kedua (biru tua)
 * - ghost: aksi biasa (garis tipis)
 * - subtle: aksi ringan tanpa bingkai (mis. di bilah alat)
 * - danger: aksi merusak yang final (merah penuh), biasanya hanya di dialog konfirmasi
 * - danger-ghost: aksi merusak di baris tabel/menu (teks merah, bingkai tipis)
 */
export type Variant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'subtle' | 'danger-ghost';
export type Size = 'xs' | 'sm' | 'md';

const variants: Record<Variant, string> = {
  primary: 'bg-yellow font-semibold text-navy-dark shadow-xs hover:bg-yellow-dark hover:shadow-sm',
  secondary: 'bg-navy font-semibold text-white shadow-xs hover:bg-navy-light hover:shadow-sm',
  danger: 'bg-error font-semibold text-white shadow-xs hover:bg-error-dark hover:shadow-sm',
  ghost:
    'border border-slate-300 bg-surface font-medium text-ink shadow-xs hover:border-slate-400 hover:bg-slate-50',
  subtle: 'font-medium text-slate-600 hover:bg-slate-100 hover:text-ink',
  'danger-ghost':
    'border border-slate-300 bg-surface font-medium text-error-fg shadow-xs hover:border-red-300 hover:bg-red-50',
};

const sizes: Record<Size, string> = {
  xs: 'h-7 gap-1 rounded-md px-2 text-xs',
  sm: 'h-8 gap-1.5 rounded-lg px-3 text-[0.8125rem]',
  md: 'h-10 gap-2 rounded-lg px-4 text-sm',
};

const base =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all duration-150 active:scale-[0.98]';

/** Kelas tombol yang sama untuk <a>/<Link> yang tampil seperti tombol. */
export const buttonClasses = (variant: Variant = 'ghost', size: Size = 'md', extra = ''): string =>
  `${base} ${sizes[size]} ${variants[variant]} ${extra}`;

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  /** Ikon di kiri teks (dekoratif; nama tombol tetap dari teksnya). */
  icon?: ReactNode;
}

export function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  icon,
  disabled,
  className = '',
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`${buttonClasses(variant, size)} disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none disabled:active:scale-100 ${className}`}
      {...rest}
    >
      {loading ? (
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
      ) : (
        icon && (
          <span aria-hidden="true" className="inline-flex [&>svg]:h-4 [&>svg]:w-4">
            {icon}
          </span>
        )
      )}
      {children}
    </button>
  );
}

const iconSizes: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-8 w-8 [&>svg]:h-4 [&>svg]:w-4',
  lg: 'h-10 w-10 [&>svg]:h-[1.125rem] [&>svg]:w-[1.125rem]',
  md: 'h-9 w-9 [&>svg]:h-[1.125rem] [&>svg]:w-[1.125rem]',
};

/** Tombol persegi berisi satu ikon. `label` wajib: dipakai sebagai nama aksesibel dan tooltip. */
export function IconButton({
  label,
  icon,
  size = 'sm',
  tone = 'default',
  className = '',
  type = 'button',
  ...rest
}: Omit<ComponentProps<'button'>, 'children'> & {
  label: string;
  icon: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  tone?: 'default' | 'danger';
}) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-lg transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${iconSizes[size]} ${tone === 'danger' ? 'text-error-fg hover:bg-red-50' : 'text-slate-500 hover:bg-slate-100 hover:text-ink'} ${className}`}
      {...rest}
    >
      {icon}
    </button>
  );
}
