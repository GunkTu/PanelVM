import { Check, MoreHorizontal } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Button';

export interface MenuAction {
  key: string;
  label: string;
  icon?: ReactNode;
  /** Aksi merusak: teks merah. Tetap minta konfirmasi di pemanggil (ConfirmDialog). */
  danger?: boolean;
  disabled?: boolean;
  /** Item tidak ditampilkan sama sekali (mempermudah kondisi di pemanggil). */
  hidden?: boolean;
  /** Tanda centang di kanan (untuk pilihan tema, filter, dsb.). */
  checked?: boolean;
  /** Garis pemisah di atas item ini. */
  separator?: boolean;
  /** Tautan ke luar (dibuka di tab baru) sebagai ganti onSelect. */
  href?: string;
  /** Dengan href: tautan unduhan di tab yang sama (tanpa membuka tab kosong). */
  download?: boolean;
  onSelect?: () => void;
}

const MENU_MIN_W = 208;

/**
 * Menu tarik-turun yang dirender di portal (tidak terpotong tabel yang bisa digulir), bisa dipakai dengan keyboard:
 * Enter/Spasi/panah bawah membuka, panah atas-bawah/Home/End berpindah, Escape menutup dan mengembalikan fokus.
 * Posisi dihitung dari tombol pemicu, membalik ke atas bila ruang di bawah tidak cukup.
 */
export function DropdownMenu({
  label,
  items,
  trigger,
  align = 'end',
}: {
  /** Nama aksesibel pemicu, mis. "Aksi lainnya untuk toko.contoh.com". */
  label: string;
  items: MenuAction[];
  /** Pemicu kustom (menerima props untuk disebar ke <button>). Bawaan: tombol ikon "⋯". */
  trigger?: (p: {
    ref: (el: HTMLButtonElement | null) => void;
    onClick: () => void;
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
    'aria-haspopup': 'menu';
    'aria-expanded': boolean;
    'aria-controls': string | undefined;
  }) => ReactNode;
  align?: 'start' | 'end';
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const menuId = useId();
  const visible = items.filter((i) => !i.hidden);

  const close = useCallback(
    (restoreFocus = true) => {
      setOpen(false);
      if (restoreFocus) anchor?.focus();
    },
    [anchor],
  );

  const openMenu = () => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    // Menu selebar isinya (min 208px): rata kanan memakai `right` agar tepi kanan menyatu dengan pemicu.
    const side =
      align === 'end'
        ? { right: Math.max(8, window.innerWidth - r.right) }
        : { left: Math.max(8, Math.min(r.left, window.innerWidth - MENU_MIN_W - 8)) };
    const room = window.innerHeight - r.bottom;
    // Perkiraan tinggi: 36px per item + padding; membalik ke atas bila bawah sempit dan atas lebih lega.
    const need = visible.length * 36 + 16;
    setPos(
      room < need && r.top > room
        ? { ...side, bottom: window.innerHeight - r.top + 6 }
        : { ...side, top: r.bottom + 6 },
    );
    setOpen(true);
  };

  useEffect(() => {
    if (!open || !pos) return;
    list.current?.querySelector<HTMLElement>('[role=menuitem]:not([disabled])')?.focus();
  }, [open, pos]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (list.current?.contains(t) || anchor?.contains(t)) return;
      close(false);
    };
    const onAway = () => close(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('scroll', onAway, true);
    window.addEventListener('resize', onAway);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('scroll', onAway, true);
      window.removeEventListener('resize', onAway);
    };
  }, [open, close, anchor]);

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu();
    }
  };

  const onMenuKey = (e: KeyboardEvent<HTMLUListElement>) => {
    const els = Array.from(
      list.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not([disabled])') ?? [],
    );
    const i = els.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      els[(n + els.length) % els.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(els.length - 1);
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // jangan ikut menutup dialog di belakangnya
      close();
    } else if (e.key === 'Tab') close(false);
  };

  const triggerProps = {
    ref: setAnchor,
    onClick: () => (open ? close(false) : openMenu()),
    onKeyDown: onTriggerKey,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
  };

  if (visible.length === 0) return null;

  return (
    <>
      {trigger ? (
        trigger(triggerProps)
      ) : (
        <IconButton
          label={label}
          icon={<MoreHorizontal aria-hidden="true" />}
          className={open ? 'bg-slate-100 text-ink' : ''}
          {...triggerProps}
        />
      )}
      {open &&
        pos &&
        createPortal(
          <ul
            ref={list}
            id={menuId}
            role="menu"
            aria-label={label}
            onKeyDown={onMenuKey}
            style={{
              left: pos.left,
              right: pos.right,
              top: pos.top,
              bottom: pos.bottom,
              minWidth: MENU_MIN_W,
            }}
            className="fixed z-50 w-max max-w-[min(22rem,calc(100vw-1rem))] rounded-xl border border-slate-200 bg-surface py-1 text-sm shadow-(--shadow-pop) animate-pop-in"
          >
            {visible.map((it) => {
              const cls = `flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors focus:outline-none disabled:cursor-not-allowed disabled:opacity-40 ${
                it.danger
                  ? 'text-error-fg hover:bg-red-50 focus:bg-red-50'
                  : 'text-slate-700 hover:bg-slate-50 focus:bg-slate-100'
              }`;
              const inner = (
                <>
                  <span
                    aria-hidden="true"
                    className="flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:h-4 [&>svg]:w-4"
                  >
                    {it.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{it.label}</span>
                  {it.checked && <Check aria-hidden="true" className="h-4 w-4 text-ink" />}
                </>
              );
              return (
                <li key={it.key} role="none">
                  {it.separator && <div className="my-1 border-t border-slate-100" />}
                  {it.href ? (
                    <a
                      role="menuitem"
                      href={it.href}
                      target={it.download ? undefined : '_blank'}
                      rel="noreferrer"
                      download={it.download || undefined}
                      onClick={() => close(false)}
                      className={cls}
                    >
                      {inner}
                    </a>
                  ) : (
                    <button
                      type="button"
                      role={it.checked !== undefined ? 'menuitemradio' : 'menuitem'}
                      aria-checked={it.checked}
                      disabled={it.disabled}
                      onClick={() => {
                        close();
                        it.onSelect?.();
                      }}
                      className={cls}
                    >
                      {inner}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>,
          document.body,
        )}
    </>
  );
}

/**
 * Sel aksi di baris tabel: satu aksi utama yang selalu terlihat (kirim lewat `primary`), sisanya di menu "⋯".
 * Tetap satu baris (tidak membungkus) sehingga tinggi baris seragam.
 */
export function RowActions({
  label,
  primary,
  items,
}: {
  /** Nama baris untuk pembaca layar, mis. nama situs: "Aksi untuk toko.contoh.com". */
  label: string;
  primary?: ReactNode;
  items: MenuAction[];
}) {
  return (
    <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
      {primary}
      <DropdownMenu label={`Aksi lainnya untuk ${label}`} items={items} />
    </div>
  );
}
