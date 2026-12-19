import { ApiError, explainStatus, getCsrfToken } from './api';

export interface UploadProgress {
  loaded: number;
  total: number;
}

/**
 * Unggah file sebagai body mentah (stream di server) dengan progress. `onProgress` menerima persen (0-100) dan
 * rincian byte; `signal` membatalkan unggahan (promise ditolak dengan kode "aborted").
 */
export function uploadRaw<T = unknown>(
  method: 'PUT' | 'POST',
  url: string,
  file: Blob,
  onProgress: (percent: number, detail: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-CSRF-Token', getCsrfToken());
    xhr.upload.onprogress = (e) =>
      e.lengthComputable &&
      onProgress(Math.round((e.loaded / e.total) * 100), { loaded: e.loaded, total: e.total });
    xhr.onerror = () =>
      reject(
        new ApiError(0, 'network', 'Unggah terputus. Periksa koneksi internet lalu coba lagi.'),
      );
    xhr.onabort = () => reject(new ApiError(0, 'aborted', 'Unggah dibatalkan.'));
    xhr.onload = () => {
      const parse = (): { error?: string; message?: string } | null => {
        try {
          return JSON.parse(xhr.responseText) as { error?: string; message?: string };
        } catch {
          return null;
        }
      };
      const data = parse();
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data as T);
      reject(
        new ApiError(
          xhr.status,
          data?.error ?? 'unknown',
          data?.message ?? `Unggah gagal. ${explainStatus(xhr.status)}`,
        ),
      );
    };
    if (signal) {
      if (signal.aborted) return reject(new ApiError(0, 'aborted', 'Unggah dibatalkan.'));
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(file);
  });
}
