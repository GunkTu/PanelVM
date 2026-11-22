-- Pengumuman/info pembaruan yang ditulis admin dan ditampilkan ke pengguna saat login.
-- max_views = berapa kali satu pengguna melihatnya (dihitung sekali per sesi login) sebelum berhenti tampil.
CREATE TABLE announcements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  max_views INTEGER NOT NULL DEFAULT 3 CHECK (max_views BETWEEN 1 AND 20),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE announcement_views (
  announcement_id TEXT NOT NULL REFERENCES announcements (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  views INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
  last_session_id TEXT,
  last_seen_at INTEGER,
  PRIMARY KEY (announcement_id, user_id)
) WITHOUT ROWID;
