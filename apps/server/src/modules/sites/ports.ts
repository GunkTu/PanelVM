/**
 * Port akses tambahan untuk web di VM: selain lewat domain (port 80), web bisa dibuka langsung di
 * http://IP-VM:<port>. Panel hanya mengatur web server; firewall VM tidak diubah.
 */
import type { Ctx } from '../../context.js';
import { PORT_MAX, PORT_MIN } from '../tasks/spec.js';

/** Rentang yang dipilih mode "otomatis". */
export const AUTO_PORT_MIN = 8001;
export const AUTO_PORT_MAX = 8999;

/** Dipakai layanan yang lazim ada di VM (database, cache, Docker). */
const SERVICE_PORTS = new Set([2375, 2376, 3306, 5432, 6379, 9000, 11211, 27017, 33060]);
/** Diblokir browser (ERR_UNSAFE_PORT), jadi web di port ini tidak bisa dibuka. */
const BROWSER_BLOCKED = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

/** Alasan sebuah port tidak boleh dipakai sebagai port akses; null = boleh (belum memeriksa bentrok). */
export function portProblem(port: number, sshPort: number): string | null {
  if (port === 80)
    return 'Port 80 dipakai lewat pilihan "Jadikan situs utama". Untuk port tambahan, pilih 1024 sampai 65535.';
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    return 'Port harus angka 1024 sampai 65535, mis. 8001.';
  if (port === sshPort) return `Port ${port} dipakai SSH VM ini. Pilih port lain, mis. 8001.`;
  if (SERVICE_PORTS.has(port))
    return `Port ${port} biasa dipakai database atau layanan lain. Pilih port lain, mis. 8001.`;
  if (port >= PORT_MIN && port <= PORT_MAX)
    return `Port ${PORT_MIN}-${PORT_MAX} dipakai panel untuk aplikasi Node.js/Python. Pilih port lain, mis. 8001.`;
  if (BROWSER_BLOCKED.has(port))
    return `Port ${port} diblokir oleh browser. Pilih port lain, mis. 8001.`;
  return null;
}

/** Port TCP yang sedang didengarkan di VM (argv tetap, hanya membaca). */
export const LISTENING_ARGV = ['ss', '-ltnH'];

/** Ambil nomor port dari keluaran `ss -ltnH` (kolom alamat lokal: 0.0.0.0:80, [::]:80, *:3000). */
export function parseListening(out: string): number[] {
  const ports = new Set<number>();
  for (const line of out.split('\n')) {
    const local = line.trim().split(/\s+/)[3];
    const m = local ? /:(\d{1,5})$/.exec(local) : null;
    if (m) ports.add(Number(m[1]));
  }
  return [...ports];
}

/** Port yang sudah tercatat panel di VM ini (situs, aplikasi, dan port internal aplikasi). */
export function takenPorts(db: Ctx['db'], vmId: string, exceptSiteId?: string): Set<number> {
  const rows = db
    .prepare(
      `SELECT listen_port AS p FROM sites WHERE vm_id = ? AND listen_port IS NOT NULL AND id != ?
       UNION SELECT public_port FROM vm_tasks WHERE vm_id = ? AND public_port IS NOT NULL
       UNION SELECT port FROM vm_tasks WHERE vm_id = ? AND port IS NOT NULL`,
    )
    .all(vmId, exceptSiteId ?? '', vmId, vmId) as { p: number }[];
  return new Set(rows.map((r) => r.p));
}

/** Port otomatis pertama yang bebas; null bila rentangnya penuh. */
export function nextPublicPort(taken: ReadonlySet<number>, sshPort: number): number | null {
  for (let p = AUTO_PORT_MIN; p <= AUTO_PORT_MAX; p++) if (p !== sshPort && !taken.has(p)) return p;
  return null;
}

/** Mencetak peringatan bila ufw aktif; panel sengaja tidak membuka port sendiri. */
export const firewallCheckArgv = (port: number): string[] => [
  'sh',
  '-c',
  'if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "^Status: active"; then echo "[peringatan] Firewall ufw aktif. Bila web tidak bisa dibuka lewat port $1, jalankan di Terminal: ufw allow $1/tcp"; fi',
  'sh',
  String(port),
];
