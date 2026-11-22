-- Deret waktu metrik VM (diambil panel tiap menit lewat SSH, retensi bawaan 5 hari; dihapus otomatis tiap jam).
-- Kolom laju (net_*, disk_*, iops) NULL pada sampel pertama atau saat penghitung VM mereset.
CREATE TABLE metric_samples (
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  cpu REAL,
  load1 REAL,
  load5 REAL,
  load15 REAL,
  mem REAL,
  swap REAL,
  disk REAL,
  net_rx REAL,
  net_tx REAL,
  disk_read REAL,
  disk_write REAL,
  iops REAL,
  PRIMARY KEY (vm_id, ts)
) WITHOUT ROWID;
