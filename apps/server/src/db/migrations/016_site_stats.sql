-- Statistik pengunjung per domain (situs dan aplikasi) dari access log, diagregat per jam di panel.
-- Isi log tidak disimpan. Retensi mengikuti METRICS_RETENTION_DAYS (bawaan 5 hari).
CREATE TABLE site_stats_hourly (
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  hour INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  bots INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  s2xx INTEGER NOT NULL DEFAULT 0,
  s3xx INTEGER NOT NULL DEFAULT 0,
  s4xx INTEGER NOT NULL DEFAULT 0,
  s5xx INTEGER NOT NULL DEFAULT 0,
  uniques INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (vm_id, domain, hour)
) WITHOUT ROWID;

-- Daftar teratas per jam (halaman, perujuk, IP); maksimal 20 per jenis per jam per pengambilan.
CREATE TABLE site_stats_top (
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  hour INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('url', 'ref', 'ip')),
  key TEXT NOT NULL,
  hits INTEGER NOT NULL,
  PRIMARY KEY (vm_id, domain, hour, kind, key)
) WITHOUT ROWID;

-- Posisi terakhir yang sudah dibaca di tiap access log, supaya hanya baris baru yang diproses.
CREATE TABLE site_log_offsets (
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vm_id, domain)
) WITHOUT ROWID;
