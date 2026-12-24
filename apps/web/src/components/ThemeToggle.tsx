import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme, type ThemePref } from '../lib/theme';
import { DropdownMenu } from './Menu';

const OPTIONS: { value: ThemePref; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Terang', icon: Sun },
  { value: 'dark', label: 'Gelap', icon: Moon },
  { value: 'system', label: 'Ikuti perangkat', icon: Monitor },
];

/** Pengalih tema (terang, gelap, ikuti perangkat). `onDark` untuk dipasang di atas header/sidebar yang selalu gelap. */
export function ThemeToggle({ onDark = false }: { onDark?: boolean }) {
  const { pref, theme, setPref } = useTheme();
  const Icon = theme === 'dark' ? Moon : Sun;
  return (
    <DropdownMenu
      label="Tema tampilan"
      items={OPTIONS.map((o) => ({
        key: o.value,
        label: o.label,
        icon: <o.icon />,
        checked: pref === o.value,
        onSelect: () => setPref(o.value),
      }))}
      trigger={(p) => (
        <button
          type="button"
          title={`Tema: ${OPTIONS.find((o) => o.value === pref)?.label}`}
          aria-label={`Tema tampilan, sekarang ${OPTIONS.find((o) => o.value === pref)?.label}`}
          className={`inline-flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${onDark ? 'text-slate-200 hover:bg-white/10 hover:text-white' : 'text-slate-500 hover:bg-slate-100 hover:text-ink'}`}
          {...p}
        >
          <Icon aria-hidden="true" className="h-5 w-5" />
        </button>
      )}
    />
  );
}
