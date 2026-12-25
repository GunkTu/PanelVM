import { isIP } from 'node:net';
import { z } from 'zod';

const base64Key32 = z.string().refine((v) => Buffer.from(v, 'base64').length === 32, {
  message: 'harus 32 byte dalam base64 (contoh: openssl rand -base64 32)',
});

/** IP atau CIDR (IPv4/IPv6) yang valid. */
export function isIpOrCidr(v: string): boolean {
  const [addr, bits, ...rest] = v.split('/');
  if (rest.length || !addr) return false;
  const ver = isIP(addr);
  if (!ver) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d{1,3}$/.test(bits) && n >= 0 && n <= (ver === 4 ? 32 : 128);
}

/**
 * TRUST_PROXY: "false", "true" (percaya semua hop, hanya aman bila panel TIDAK bisa dijangkau selain lewat proxy),
 * atau daftar IP/CIDR proxy tepercaya dipisah koma (disarankan: IP Nginx Proxy Manager).
 */
export const trustProxySchema = z
  .string()
  .default('false')
  .transform((raw, ctx): boolean | string[] => {
    const v = raw.trim();
    if (v === 'true') return true;
    if (v === 'false' || v === '') return false;
    const list = v.split(',').map((x) => x.trim());
    if (!list.every(isIpOrCidr)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'harus "true", "false", atau daftar IP/CIDR proxy dipisah koma (contoh: 192.168.1.10,10.0.0.0/8)',
      });
      return z.NEVER;
    }
    return list;
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_ORIGIN: z.url(),
  DATABASE_PATH: z.string().min(1),
  SECRETS_MASTER_KEY: base64Key32,
  SESSION_SECRET: z.string().min(32, 'minimal 32 karakter'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  /** Login Google (opsional). Isi keduanya atau kosongkan keduanya; lihat docs/DEPLOY.md. */
  GOOGLE_CLIENT_ID: z.string().trim().min(10).max(200).optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().min(10).max(200).optional(),
  TRUST_PROXY: trustProxySchema,
  /**
   * HANYA untuk uji lewat IP lokal tanpa HTTPS. Cookie sesi tidak lagi `Secure`/`__Host-`, jadi password dan
   * sesi berjalan sebagai teks biasa di jaringan. JANGAN dipakai bila panel bisa dijangkau dari internet.
   */
  INSECURE_HTTP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Retensi audit log (hari). Catatan lebih lama dihapus otomatis. */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
  /** Interval pengambilan metrik monitoring (detik). 0 = nonaktif. Minimal 15 detik. */
  METRICS_INTERVAL_SEC: z.coerce
    .number()
    .int()
    .refine((n) => n === 0 || (n >= 15 && n <= 3600), 'harus 0 (mati) atau 15-3600')
    .default(60),
  /** Interval pembacaan access log untuk statistik web (detik). 0 = nonaktif. */
  SITE_STATS_INTERVAL_SEC: z.coerce
    .number()
    .int()
    .refine((n) => n === 0 || (n >= 60 && n <= 3600), 'harus 0 (mati) atau 60-3600')
    .default(300),
  /** Lama metrik monitoring disimpan (hari); data lebih lama dihapus otomatis. */
  METRICS_RETENTION_DAYS: z.coerce.number().int().min(1).max(30).default(5),
  /** Interval pemeriksaan status VM (detik). 0 = nonaktif. */
  VM_CHECK_INTERVAL_SEC: z.coerce.number().int().min(0).max(3600).default(60),
  /** Batas ukuran satu upload file/SQL/source code (MB). */
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(10240).default(512),
  /** Batas ukuran satu file yang diunggah lewat File Manager (MB); di-stream ke VM, tidak ditampung di memori. */
  MAX_FILE_UPLOAD_MB: z.coerce.number().int().min(1).max(51200).default(10240),
  /** Lama item di Tempat Sampah file manager sebelum dihapus otomatis (hari). */
  TRASH_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Batas ukuran satu item yang dipindah ke sampah bila sampah berada di disk lain daripada item itu (MB). */
  TRASH_MAX_CROSS_DEVICE_MB: z.coerce.number().int().min(1).max(102400).default(1024),
  /** Batas ukuran arsip yang diunduh langsung oleh VM saat deploy dari URL (MB). */
  MAX_URL_DEPLOY_MB: z.coerce.number().int().min(1).max(20480).default(2048),
  /**
   * Domain dasar preview (mis. thegt.my.id). Alamat preview = pv-<acak>.<domain>. Kosong = fitur preview mati.
   * Wildcard DNS dan tunnel/proxy untuk *.<domain> harus mengarah ke panel (lihat docs/DEPLOY.md).
   */
  PREVIEW_BASE_DOMAIN: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^(?=.{3,200}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/,
      'harus nama domain tanpa http:// dan tanpa wildcard (contoh: thegt.my.id)',
    )
    .optional(),
});

export type Env = z.infer<typeof schema>;

export class EnvError extends Error {}

/** Validasi env saat startup. Pesan hanya memuat NAMA variabel, tidak pernah nilainya. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`);
    throw new EnvError(
      `Konfigurasi environment tidak valid. Perbaiki variabel berikut di .env:\n${lines.join('\n')}`,
    );
  }
  if (!result.data.GOOGLE_CLIENT_ID !== !result.data.GOOGLE_CLIENT_SECRET) {
    throw new EnvError(
      'Konfigurasi environment tidak valid. Perbaiki variabel berikut di .env:\n- GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET: isi keduanya, atau kosongkan keduanya.',
    );
  }
  if (
    result.success &&
    result.data.INSECURE_HTTP &&
    !result.data.APP_ORIGIN.startsWith('http://')
  ) {
    throw new EnvError(
      'Konfigurasi environment tidak valid. Perbaiki variabel berikut di .env:\n- INSECURE_HTTP: hanya boleh dipakai bila APP_ORIGIN diawali http:// (contoh http://192.168.1.50:3000). Untuk https:// hapus INSECURE_HTTP.',
    );
  }
  return result.data;
}
