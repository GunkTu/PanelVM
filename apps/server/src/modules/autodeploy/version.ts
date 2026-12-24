/**
 * Evaluasi batas versi yang tertulis di kode sumber: composer.json (`"php": "^8.1"`), package.json
 * (`"engines": {"node": ">=18"}`), dan pyproject (`requires-python = ">=3.9,<4"`).
 *
 * Sengaja kecil dan hanya memahami operator yang umum: ^ ~ >= > <= < = != ~= == (dengan .*), wildcard x/*,
 * rentang "a - b", AND (spasi atau koma), dan OR (`||` atau `|`). Yang tidak dikenali dianggap TIDAK membatasi
 * (hasilnya "memenuhi"), supaya batas yang aneh tidak memblokir deploy; pemeriksaan sebenarnya tetap dilakukan
 * composer/npm/pip saat dijalankan.
 */
export type Ver = [number, number, number];

/** "8.2", "v20.11.1", "3.11.4rc1" -> [8,2,0]; null bila tidak ada angka di depan. */
export function parseVersion(v: string): Ver | null {
  const m = /^\s*v?(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?/i.exec(v);
  if (!m) return null;
  const n = (s: string | undefined) => (s === undefined || /[x*]/i.test(s) ? 0 : Number(s));
  return [Number(m[1]), n(m[2]), n(m[3])];
}

function cmp(a: Ver, b: Ver): number {
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

/** Berapa komponen yang ditulis eksplisit ("8" = 1, "8.1" = 2, "8.1.4" = 3, "8.1.*" = 2). */
function precision(v: string): number {
  const m = /^\s*[~^<>=!v]*\s*(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?/i.exec(v);
  if (!m) return 3;
  if (m[2] === undefined || /[x*]/i.test(m[2])) return 1;
  if (m[3] === undefined || /[x*]/i.test(m[3])) return 2;
  return 3;
}

function inRange(v: Ver, lo: Ver | null, hi: Ver | null): boolean {
  return (lo === null || cmp(v, lo) >= 0) && (hi === null || cmp(v, hi) < 0);
}

/** Satu pembanding tunggal, mis. "^8.1", ">=3.9", "==3.11.*", "~=3.9". Tidak dikenali -> true. */
function atom(v: Ver, raw: string): boolean {
  const s = raw.trim();
  if (s === '' || s === '*' || /^[x*]$/i.test(s)) return true;
  const m = /^(\^|~=|~|>=|<=|==|!=|=|>|<)?\s*v?(\d[\w.*+-]*)$/i.exec(s);
  if (!m) return true;
  const op = m[1] ?? '';
  const target = parseVersion(m[2]!);
  if (!target) return true;
  const p = precision(m[2]!);
  const bump = (t: Ver, level: 0 | 1 | 2): Ver =>
    level === 0 ? [t[0] + 1, 0, 0] : level === 1 ? [t[0], t[1] + 1, 0] : [t[0], t[1], t[2] + 1];

  switch (op) {
    case '>=':
      return cmp(v, target) >= 0;
    case '<=':
      // "<=8.2" admits every 8.2.x
      return p < 3 ? cmp(v, bump(target, (p - 1) as 0 | 1)) < 0 : cmp(v, target) <= 0;
    case '>':
      return p < 3 ? cmp(v, bump(target, (p - 1) as 0 | 1)) >= 0 : cmp(v, target) > 0;
    case '<':
      return cmp(v, target) < 0;
    case '^': {
      // ^1.2.3 := >=1.2.3 <2.0.0 ; ^0.2.3 := <0.3.0 ; ^0.0.3 := <0.0.4
      if (target[0] > 0) return inRange(v, target, bump(target, 0));
      if (target[1] > 0 || p < 3) return inRange(v, target, bump(target, 1));
      return inRange(v, target, bump(target, 2));
    }
    case '~':
      // Semantik composer (lebih longgar dari npm): ~1.2.3 := >=1.2.3 <1.3.0 ; ~1.2 := >=1.2 <2.0 ; ~1 := <2.0
      return inRange(v, target, bump(target, p >= 3 ? 1 : 0));
    case '~=':
      // PEP 440: ~=3.9 := >=3.9 <4.0 ; ~=3.9.1 := >=3.9.1 <3.10
      return inRange(v, target, bump(target, p >= 3 ? 1 : 0));
    case '!=':
      return !(p < 3 ? inRange(v, target, bump(target, (p - 1) as 0 | 1)) : cmp(v, target) === 0);
    default:
      // "", "=", "==": versi persis, atau seluruh seri bila ditulis parsial/wildcard ("8.1", "8.1.*")
      return p < 3 ? inRange(v, target, bump(target, (p - 1) as 0 | 1)) : cmp(v, target) === 0;
  }
}

/** Satu rentang: banyak pembanding digabung AND, atau "a - b". */
function range(v: Ver, raw: string): boolean {
  const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(raw);
  if (hyphen) {
    const lo = parseVersion(hyphen[1]!);
    const hiRaw = hyphen[2]!;
    const hi = parseVersion(hiRaw);
    if (!lo || !hi) return true;
    const p = precision(hiRaw);
    const hiExclusive: Ver =
      p === 1 ? [hi[0] + 1, 0, 0] : p === 2 ? [hi[0], hi[1] + 1, 0] : [hi[0], hi[1], hi[2] + 1];
    return inRange(v, lo, hiExclusive);
  }
  // "> = 8" tidak mungkin; pisahkan di spasi dan koma, lalu gabungkan operator yang terpisah ("&gt;= 8.1").
  const tokens = raw
    .replace(/,/g, ' ')
    .replace(/(>=|<=|==|!=|~=|[\^~<>=])\s+(?=\d|v\d)/g, '$1')
    .split(/\s+/)
    .filter(Boolean);
  return tokens.every((t) => atom(v, t));
}

/** Apakah `version` memenuhi `constraint`? Batas kosong atau tidak dikenali -> true. */
export function satisfies(version: string, constraint: string | null | undefined): boolean {
  if (!constraint) return true;
  const v = parseVersion(version);
  if (!v) return true;
  // Hilangkan penanda stabilitas composer ("@dev", "-dev") dan komentar.
  const cleaned = constraint.replace(/@\w+/g, '').trim();
  if (cleaned === '') return true;
  return cleaned.split(/\s*\|\|?\s*/).some((part) => range(v, part));
}

/** Pilih versi pertama menurut urutan preferensi yang memenuhi batas. */
export function pickVersion(
  candidates: readonly string[],
  constraint: string | null | undefined,
  prefer: readonly string[],
): string | null {
  const ok = candidates.filter((c) => satisfies(c, constraint));
  for (const p of prefer) if (ok.includes(p)) return p;
  return (
    [...ok].sort((a, b) => cmp(parseVersion(b) ?? [0, 0, 0], parseVersion(a) ?? [0, 0, 0]))[0] ??
    null
  );
}
