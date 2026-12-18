-- Sewa dipindah dari per-client ke PER VM: tiap VM punya masa sewa sendiri (satu client boleh punya banyak VM
-- dengan sewa berbeda). Tambah profil paket (TRIAL, 1 BULAN, 2 BULAN, atau kustom) yang dikelola admin.
-- Waktu = epoch milidetik UTC; uang = rupiah bulat.
CREATE TABLE billing_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  months INTEGER NOT NULL DEFAULT 0 CHECK (months BETWEEN 0 AND 60),
  days INTEGER NOT NULL DEFAULT 0 CHECK (days BETWEEN 0 AND 366),
  price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
  created_at INTEGER NOT NULL,
  CHECK (months > 0 OR days > 0)
);
INSERT INTO billing_profiles (name, months, days, price, created_at) VALUES
  ('TRIAL', 0, 7, 0, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('1 BULAN', 1, 0, 0, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('2 BULAN', 2, 0, 0, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- preview_mode: 'follow' = preview web berhenti saat sewa VM habis (+ preview_extra_months bila diatur); 'permanent' = tidak terikat.
-- plan_label: nama paket terakhir yang diterapkan (TRIAL, 1 BULAN, Kustom, ...).
CREATE TABLE vm_billing (
  vm_id TEXT PRIMARY KEY REFERENCES vms (id) ON DELETE CASCADE,
  plan_label TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  monthly_price INTEGER NOT NULL DEFAULT 0 CHECK (monthly_price >= 0),
  paid_until INTEGER NOT NULL,
  preview_mode TEXT NOT NULL DEFAULT 'follow' CHECK (preview_mode IN ('follow', 'permanent')),
  preview_extra_months INTEGER NOT NULL DEFAULT 0 CHECK (preview_extra_months BETWEEN 0 AND 120),
  note TEXT NOT NULL DEFAULT '',
  -- Tahap notifikasi yang sudah dikirim untuk masa sewa saat ini: 0 belum, 1 hampir habis, 2 sudah habis.
  notified_stage INTEGER NOT NULL DEFAULT 0 CHECK (notified_stage IN (0, 1, 2)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE vm_billing_payments (
  id TEXT PRIMARY KEY,
  vm_id TEXT NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  paid_at INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  months INTEGER NOT NULL DEFAULT 0 CHECK (months BETWEEN 0 AND 60),
  days INTEGER NOT NULL DEFAULT 0 CHECK (days BETWEEN 0 AND 366),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  period_from INTEGER NOT NULL,
  period_to INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_vm_billing_payments_vm ON vm_billing_payments (vm_id, paid_at DESC);

-- Pindahkan data lama: data sewa client disalin ke SETIAP VM miliknya; riwayat pembayaran ke VM tertua miliknya
-- (agar jumlah uang tidak terhitung ganda).
INSERT INTO vm_billing (vm_id, plan_label, started_at, monthly_price, paid_until, preview_mode,
                        preview_extra_months, note, notified_stage, created_at, updated_at)
SELECT va.vm_id, '', b.started_at, b.monthly_price, b.paid_until, b.preview_mode, b.preview_extra_months,
       b.note, b.notified_stage, b.created_at, b.updated_at
FROM billing_accounts b JOIN vm_access va ON va.user_id = b.user_id;

INSERT INTO vm_billing_payments (id, vm_id, paid_at, label, months, days, amount, period_from, period_to, note, created_by, created_at)
SELECT p.id, p.vm_id, p.paid_at, '', p.months, 0, p.amount, p.period_from, p.period_to, p.note, p.created_by, p.created_at
FROM (
  SELECT bp.*, (SELECT va.vm_id FROM vm_access va JOIN vms v ON v.id = va.vm_id
                WHERE va.user_id = bp.user_id ORDER BY v.created_at, v.id LIMIT 1) AS vm_id
  FROM billing_payments bp
) p WHERE p.vm_id IS NOT NULL;

DROP TABLE billing_payments;
DROP TABLE billing_accounts;
