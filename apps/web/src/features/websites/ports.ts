export type PortMode = 'auto' | 'custom' | 'none';
export interface PortChoice {
  mode: PortMode;
  text: string;
}

export const AUTO_PORT: PortChoice = { mode: 'auto', text: '' };

/** Pemeriksaan awal; server memeriksa lagi port sistem dan port yang sudah terpakai. */
export function portTextProblem(c: PortChoice): string | null {
  if (c.mode !== 'custom' || c.text.trim() === '') return null;
  const n = Number(c.text);
  return Number.isInteger(n) && n >= 1024 && n <= 65535
    ? null
    : 'Port harus angka 1024 sampai 65535, mis. 8001.';
}

/** Nilai untuk server; null = isian port sendiri belum lengkap atau salah. */
export function portValue(c: PortChoice): 'auto' | 'none' | number | null {
  if (c.mode !== 'custom') return c.mode;
  return c.text.trim() === '' || portTextProblem(c) ? null : Number(c.text);
}
