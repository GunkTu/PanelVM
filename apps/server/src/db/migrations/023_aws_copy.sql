-- Salin situs ke server cadangan AWS (hanya admin). Satu target AWS per panel.
-- ssh_private_key_enc: AES-256-GCM (konteks aws.key:1); tidak pernah dikirim ke browser, log, atau audit.
-- host_key_fingerprint: NULL = belum disetujui admin, koneksi ditolak.
CREATE TABLE aws_target (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL DEFAULT 'ubuntu',
  ssh_private_key_enc TEXT NOT NULL,
  ssh_public_key TEXT NOT NULL,
  host_key_fingerprint TEXT,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER
);

-- Pilihan dan hasil salinan terakhir per situs (site_id) atau aplikasi Node (task_id). Tepat satu terisi.
-- db_choice: JSON {mode, name?} (tanpa kredensial). last_failed_step: langkah yang gagal pada salinan terakhir
-- (mis. "database"), dipakai UI untuk menawarkan "Salin tanpa data database".
CREATE TABLE aws_copies (
  id TEXT PRIMARY KEY,
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  site_id TEXT REFERENCES sites (id) ON DELETE CASCADE,
  task_id TEXT REFERENCES vm_tasks (id) ON DELETE CASCADE,
  db_choice TEXT,
  last_at INTEGER,
  last_ok INTEGER CHECK (last_ok IN (0, 1)),
  last_failed_step TEXT,
  last_summary TEXT,
  CHECK ((site_id IS NOT NULL) + (task_id IS NOT NULL) = 1)
);
CREATE UNIQUE INDEX idx_aws_copies_site ON aws_copies (site_id) WHERE site_id IS NOT NULL;
CREATE UNIQUE INDEX idx_aws_copies_task ON aws_copies (task_id) WHERE task_id IS NOT NULL;
