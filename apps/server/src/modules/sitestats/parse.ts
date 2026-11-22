/**
 * Statistik pengunjung dari access log (format "combined" milik Nginx/Apache). Semua pemrosesan terjadi di panel
 * dari potongan baris baru yang dikirim skrip baca-saja di VM; isi log tidak disimpan, hanya agregat per jam.
 */
export interface HourAgg {
  requests: number;
  views: number;
  bots: number;
  bytes: number;
  s2: number;
  s3: number;
  s4: number;
  s5: number;
  ips: Set<string>;
  urls: Map<string, number>;
  refs: Map<string, number>;
  ipHits: Map<string, number>;
}

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const LINE =
  /^(\S+) \S+ \S+ \[(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})\] "(?:([A-Z]+) (\S+)(?: [^"]*)?|[^"]*)" (\d{3}) (\d+|-) "([^"]*)" "([^"]*)"/;

/** Berkas statis dan endpoint mesin: tidak dihitung sebagai "tampilan halaman". */
const ASSET =
  /\.(css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|json|xml|txt|pdf|zip|gz)$/i;
const BOT =
  /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|headless|monitor|uptime|pingdom|curl\/|wget\/|python-requests|go-http-client|okhttp|libwww|scrapy/i;

export interface ParsedLine {
  /** Awal jam (UTC) dalam ms. */
  hour: number;
  ip: string;
  method: string;
  path: string;
  status: number;
  bytes: number;
  referrerHost: string | null;
  bot: boolean;
  view: boolean;
}

export const HOUR_MS = 3_600_000;

export function parseLine(line: string, ownDomain: string): ParsedLine | null {
  const m = LINE.exec(line);
  if (!m) return null;
  const month = MONTHS[m[3]!];
  if (month === undefined) return null;
  const offMin = (m[8] === '-' ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
  const utc =
    Date.UTC(Number(m[4]), month, Number(m[2]), Number(m[5]), Number(m[6]), Number(m[7])) -
    offMin * 60_000;
  if (!Number.isFinite(utc)) return null;
  const method = m[11] ?? '';
  const rawPath = m[12] ?? '';
  const path = (rawPath.split('?')[0] ?? '').slice(0, 200) || '/';
  const status = Number(m[13]);
  const ua = m[16] ?? '';
  const bot = BOT.test(ua);
  let referrerHost: string | null = null;
  const ref = m[15] ?? '-';
  if (ref !== '-' && ref !== '') {
    try {
      const h = new URL(ref).hostname.toLowerCase();
      if (h && h !== ownDomain.toLowerCase()) referrerHost = h.slice(0, 100);
    } catch {
      referrerHost = null;
    }
  }
  const view =
    method === 'GET' &&
    !bot &&
    !ASSET.test(path) &&
    ((status >= 200 && status < 300) || status === 304);
  return {
    hour: Math.floor(utc / HOUR_MS) * HOUR_MS,
    ip: m[1]!.slice(0, 64),
    method,
    path,
    status,
    bytes: m[14] === '-' ? 0 : Number(m[14]),
    referrerHost,
    bot,
    view,
  };
}

const newAgg = (): HourAgg => ({
  requests: 0,
  views: 0,
  bots: 0,
  bytes: 0,
  s2: 0,
  s3: 0,
  s4: 0,
  s5: 0,
  ips: new Set(),
  urls: new Map(),
  refs: new Map(),
  ipHits: new Map(),
});

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

/** Gabungkan baris-baris log menjadi agregat per jam. Baris lebih tua dari `minHour` dibuang. */
export function aggregate(
  lines: Iterable<string>,
  ownDomain: string,
  minHour: number,
): Map<number, HourAgg> {
  const out = new Map<number, HourAgg>();
  for (const line of lines) {
    const p = parseLine(line, ownDomain);
    if (!p || p.hour < minHour) continue;
    let a = out.get(p.hour);
    if (!a) out.set(p.hour, (a = newAgg()));
    a.requests += 1;
    a.bytes += p.bytes;
    if (p.status >= 500) a.s5 += 1;
    else if (p.status >= 400) a.s4 += 1;
    else if (p.status >= 300) a.s3 += 1;
    else a.s2 += 1;
    if (p.bot) {
      a.bots += 1;
      continue;
    }
    a.ips.add(p.ip);
    bump(a.ipHits, p.ip);
    if (p.view) {
      a.views += 1;
      bump(a.urls, p.path);
    }
    if (p.referrerHost && p.view) bump(a.refs, p.referrerHost);
  }
  return out;
}

export const topN = (m: Map<string, number>, n = 20): [string, number][] =>
  [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

/**
 * Skrip (dijalankan lewat `sh -s`): untuk tiap baris daftar "kunci jalur offset" membaca log baru sejak offset
 * (maks. 20.000 baris, hanya baris utuh) dan mencetaknya di antara penanda. offset -1 = mulai dari ~4 MB terakhir;
 * offset lebih besar dari ukuran berkas (log dirotasi) = mulai dari awal. Badan skrip statis; daftar dikirim sebagai
 * heredoc ber-delimiter bertanda kutip (tidak ada ekspansi shell) dan hanya dibaca sebagai data oleh `read`.
 * Baris daftar dibuat panel dari domain yang sudah divalidasi regex ketat, jadi tidak bisa memuat delimiter.
 */
export function statsScript(list: string): string {
  if (list.includes('PANELVM_LIST')) throw new Error('Daftar tidak valid');
  return `while read -r key path off; do
  [ -n "$key" ] || continue
  size=$(stat -c %s "$path" 2>/dev/null) || { echo "##skip $key"; continue; }
  if [ "$off" = "-1" ]; then off=$((size - 4194304)); [ "$off" -lt 0 ] && off=0; fi
  [ "$off" -gt "$size" ] && off=0
  tmp=$(mktemp)
  tail -c +$((off + 1)) "$path" 2>/dev/null | head -n 20000 > "$tmp"
  n=$(wc -c < "$tmp")
  if [ "$n" -gt 0 ] && [ "$(tail -c 1 "$tmp" | od -An -tx1 | tr -d ' 
')" != "0a" ]; then
    partial=$(tail -n 1 "$tmp" | wc -c)
    n=$((n - partial))
  fi
  echo "##site $key $((off + n)) $size"
  head -c "$n" "$tmp"
  echo "##end"
  rm -f "$tmp"
done <<'PANELVM_LIST'
${list}PANELVM_LIST
`;
}

export interface SiteChunk {
  key: string;
  newOffset: number;
  size: number;
  lines: string[];
}

/** Uraikan keluaran STATS_SCRIPT. Kunci yang dilewati (log belum ada) tidak ikut. */
export function parseChunks(out: string): SiteChunk[] {
  const chunks: SiteChunk[] = [];
  let cur: SiteChunk | null = null;
  for (const line of out.split('\n')) {
    const head = /^##site (\S+) (\d+) (\d+)$/.exec(line);
    if (head) {
      cur = { key: head[1]!, newOffset: Number(head[2]), size: Number(head[3]), lines: [] };
      continue;
    }
    if (line === '##end') {
      if (cur) chunks.push(cur);
      cur = null;
      continue;
    }
    if (cur && line) cur.lines.push(line);
  }
  return chunks;
}
