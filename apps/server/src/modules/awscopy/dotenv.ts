/**
 * Pembaca .env sederhana (cukup untuk DB_* dan PORT). Mendukung `export KEY=...`, nilai berkutip ganda/tunggal,
 * dan komentar di akhir baris untuk nilai tanpa kutip. Hasilnya TIDAK PERNAH dicatat ke log atau audit.
 */
export function parseDotenv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const rest = m[2]!;
    let value: string;
    if (rest.startsWith('"')) {
      let v = '';
      let i = 1;
      for (; i < rest.length; i += 1) {
        const c = rest[i]!;
        if (c === '\\' && i + 1 < rest.length) {
          const n = rest[i + 1]!;
          v += n === 'n' ? '\n' : n;
          i += 1;
        } else if (c === '"') break;
        else v += c;
      }
      value = v;
    } else if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      value = end === -1 ? rest.slice(1) : rest.slice(1, end);
    } else {
      value = rest.replace(/\s+#.*$/, '').trim();
    }
    out[key] = value;
  }
  return out;
}

export interface EnvDb {
  /** mysql = MySQL/MariaDB, pgsql = PostgreSQL, other = jenis lain (mis. sqlite). null = tidak ada DB_CONNECTION. */
  engine: 'mysql' | 'pgsql' | 'other' | null;
  database: string | null;
  username: string | null;
  host: string | null;
}

/** Ambil informasi database dari isi .env. Password sengaja tidak ikut. */
export function envDatabase(vars: Record<string, string>): EnvDb {
  const conn = (vars.DB_CONNECTION ?? '').toLowerCase();
  const engine: EnvDb['engine'] = !conn
    ? vars.DB_DATABASE
      ? 'mysql'
      : null
    : conn === 'mysql' || conn === 'mariadb'
      ? 'mysql'
      : conn === 'pgsql' || conn === 'postgres' || conn === 'postgresql'
        ? 'pgsql'
        : 'other';
  return {
    engine,
    database: vars.DB_DATABASE || null,
    username: vars.DB_USERNAME || null,
    host: vars.DB_HOST || null,
  };
}
