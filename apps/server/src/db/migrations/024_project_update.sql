-- Perbarui proyek yang sudah di-deploy (Deploy Otomatis > "Perbarui").
-- git_url/git_branch: sumber Git terakhir dipakai untuk pembaruan (URL https tanpa kredensial, sama seperti vm_tasks),
--   supaya formulir Perbarui terisi otomatis. NULL = belum pernah diperbarui dari Git (atau situs dibuat dari arsip).
-- keep_paths: JSON larik jalur relatif (terhadap folder proyek) yang TIDAK ditimpa saat pembaruan, mis. berkas
--   konfigurasi koneksi database. Diisi dari pilihan "Lindungi berkas" pada pembaruan terakhir yang berhasil.
-- updated_at: waktu pembaruan terakhir yang berhasil (ms epoch).
ALTER TABLE sites ADD COLUMN git_url TEXT;
ALTER TABLE sites ADD COLUMN git_branch TEXT;
ALTER TABLE sites ADD COLUMN keep_paths TEXT;
ALTER TABLE sites ADD COLUMN updated_at INTEGER;

ALTER TABLE vm_tasks ADD COLUMN keep_paths TEXT;
ALTER TABLE vm_tasks ADD COLUMN updated_at INTEGER;
