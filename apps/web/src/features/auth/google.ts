import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

/** Server menentukan apakah login Google diaktifkan (ada kredensial di env). */
export function useGoogleEnabled(): boolean {
  const q = useQuery({
    queryKey: ['google-config'],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => api<{ enabled: boolean }>('/api/auth/google/config'),
  });
  return q.data?.enabled === true;
}

/** Minta alamat Google ke server lalu pindahkan browser ke sana. */
export async function goToGoogle(
  path: '/api/auth/google/login' | '/api/auth/google/link',
  body: object = {},
): Promise<void> {
  const { url } = await api<{ url: string }>(path, { method: 'POST', body });
  window.location.assign(url);
}

interface GoogleMessage {
  tone: 'success' | 'error' | 'info';
  text: string;
}

const MESSAGES: Record<string, GoogleMessage> = {
  linked: {
    tone: 'success',
    text: 'Akun Google tersambung. Lain kali cukup pilih Masuk dengan Google, lalu masukkan kode authenticator.',
  },
  cancelled: { tone: 'info', text: 'Proses Google dibatalkan. Tidak ada yang berubah.' },
  expired: {
    tone: 'error',
    text: 'Proses Google kedaluwarsa atau dilanjutkan di browser lain. Ulangi dari tombol Google di browser ini.',
  },
  failed: {
    tone: 'error',
    text: 'Akun Google Anda tidak bisa dipastikan. Ulangi sekali lagi; bila tetap, hubungi admin.',
  },
  unreachable: {
    tone: 'error',
    text: 'Panel tidak bisa menghubungi Google. Coba lagi sebentar; bila tetap, masuk dengan email dan password lalu beri tahu admin.',
  },
  misconfigured: {
    tone: 'error',
    text: 'Pengaturan login Google di server belum benar. Masuk dengan email dan password lalu beri tahu admin.',
  },
  unlinked: {
    tone: 'error',
    text: 'Akun Google ini belum tersambung ke akun panel mana pun. Masuk dulu dengan email dan password, lalu sambungkan dari menu Akun Saya.',
  },
  rejected: {
    tone: 'error',
    text: 'Akun ini sedang tidak bisa masuk lewat Google. Tunggu beberapa menit, coba email dan password, atau hubungi admin.',
  },
  in_use: {
    tone: 'error',
    text: 'Akun Google itu sudah tersambung ke akun panel lain. Pilih akun Google yang lain atau hubungi admin.',
  },
  no_2fa: {
    tone: 'error',
    text: 'Authenticator akun ini belum aktif. Masuk dengan email dan password dulu untuk memasangnya.',
  },
  maintenance: {
    tone: 'error',
    text: 'Panel sedang dalam pemeliharaan. Coba lagi beberapa saat.',
  },
};

/** Pesan untuk kode di `?google=`; kode yang tidak dikenal diabaikan. */
export const googleMessage = (code: string | null): GoogleMessage | undefined =>
  code !== null && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined;
