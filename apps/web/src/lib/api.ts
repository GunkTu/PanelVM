export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let csrfToken = '';
let onUnauthorized: (() => void) | null = null;

export const getCsrfToken = (): string => csrfToken;
export const setCsrfToken = (t: string): void => {
  csrfToken = t;
};
export const setUnauthorizedHandler = (fn: () => void): void => {
  onUnauthorized = fn;
};

/**
 * Pesan untuk kegagalan yang tidak membawa pesan dari panel (mis. balasan HTML dari proxy). Tiap pesan menyebut
 * apa yang terjadi, kemungkinan penyebabnya, dan langkah berikutnya.
 */
export function explainStatus(status: number): string {
  if (status === 502 || status === 503 || status === 504)
    return `Panel tidak merespons (HTTP ${status}). Biasanya server panel sedang restart atau mati. Tunggu sekitar 1 menit lalu muat ulang halaman; bila tetap begini, admin perlu mengecek layanan panel (systemctl status panelvm) dan tujuan proxy di Nginx Proxy Manager.`;
  if (status === 413)
    return 'Data yang dikirim terlalu besar (HTTP 413) dan ditolak sebelum sampai ke panel. Kecilkan ukuran berkas, atau admin menaikkan batas client_max_body_size di Nginx Proxy Manager.';
  if (status === 403)
    return 'Permintaan ditolak (HTTP 403). Sesi keamanan Anda mungkin kedaluwarsa atau Anda tidak punya izin. Muat ulang halaman; bila tetap, masuk ulang atau hubungi admin.';
  if (status === 404)
    return 'Alamat yang diminta tidak ditemukan (HTTP 404). Bisa jadi panel belum diperbarui ke versi terbaru. Muat ulang halaman dengan Ctrl+F5; bila tetap, hubungi admin.';
  if (status === 429)
    return 'Terlalu banyak permintaan (HTTP 429). Tunggu sebentar lalu coba lagi.';
  if (status >= 500)
    return `Server panel mengalami masalah (HTTP ${status}). Coba lagi beberapa saat; bila terus terjadi, hubungi admin dan sebutkan waktu kejadiannya.`;
  return `Permintaan gagal (HTTP ${status}). Muat ulang halaman lalu coba lagi; bila berulang, hubungi admin.`;
}

/** Panggilan API same-origin. Pesan error dari server sudah berbahasa Indonesia dan aman ditampilkan. */
export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = init.method ?? 'GET';
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'X-CSRF-Token': csrfToken } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new ApiError(
      0,
      'network',
      'Tidak bisa menghubungi server. Periksa koneksi internet Anda lalu coba lagi.',
    );
  }
  const data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
    throw new ApiError(
      res.status,
      data?.error ?? 'unknown',
      data?.message ?? explainStatus(res.status),
    );
  }
  return data as T;
}
