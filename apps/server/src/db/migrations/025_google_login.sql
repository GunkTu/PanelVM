-- Login Google: client menyambungkan akun Google-nya ke akun panel buatan admin.
-- google_sub: ID tetap akun Google (klaim "sub"); satu akun Google hanya untuk satu akun panel.
-- google_email: hanya untuk ditampilkan, TIDAK dipakai untuk mencocokkan akun.
ALTER TABLE users ADD COLUMN google_sub TEXT;
ALTER TABLE users ADD COLUMN google_email TEXT;
ALTER TABLE users ADD COLUMN google_linked_at INTEGER;
CREATE UNIQUE INDEX users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;
