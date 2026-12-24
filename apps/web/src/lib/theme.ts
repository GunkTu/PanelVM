import { useSyncExternalStore } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';

const KEY = 'panelvm-theme';
const listeners = new Set<() => void>();
const mq =
  typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** Tema yang benar-benar tampil (mengikuti sistem bila pilihannya "system"). */
export function resolveTheme(pref: ThemePref): 'light' | 'dark' {
  return pref === 'system' ? (mq?.matches ? 'dark' : 'light') : pref;
}

function apply(pref: ThemePref): void {
  document.documentElement.classList.toggle('dark', resolveTheme(pref) === 'dark');
}

let current: ThemePref = readPref();

export function setThemePref(pref: ThemePref): void {
  current = pref;
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    /* penyimpanan diblokir: pilihan hanya berlaku di sesi ini */
  }
  apply(pref);
  listeners.forEach((l) => l());
}

mq?.addEventListener?.('change', () => {
  if (current === 'system') {
    apply(current);
    listeners.forEach((l) => l());
  }
});

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export function useTheme(): {
  pref: ThemePref;
  theme: 'light' | 'dark';
  setPref: (p: ThemePref) => void;
} {
  const pref = useSyncExternalStore(subscribe, () => current);
  return { pref, theme: resolveTheme(pref), setPref: setThemePref };
}
