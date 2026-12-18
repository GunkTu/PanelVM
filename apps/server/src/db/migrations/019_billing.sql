-- Sewa sederhana per client: tanggal mulai, biaya per bulan, dibayar sampai kapan. Pembayaran dicatat manual oleh admin.
-- Semua waktu berupa epoch milidetik (UTC). Biaya dalam rupiah (bilangan bulat).
-- preview_mode: 'follow' = preview web berhenti saat masa sewa habis (ditambah preview_extra_months bulan bila diatur admin);
--               'permanent' = preview web tidak terikat masa sewa.
CREATE TABLE billing_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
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

CREATE TABLE billing_payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  paid_at INTEGER NOT NULL,
  months INTEGER NOT NULL CHECK (months BETWEEN 1 AND 60),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  period_from INTEGER NOT NULL,
  period_to INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_billing_payments_user ON billing_payments (user_id, paid_at DESC);
