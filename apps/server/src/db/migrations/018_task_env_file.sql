-- Aplikasi Node/Python: file variabel lingkungan (relatif terhadap folder proyek) yang dimuat unit systemd.
-- NULL = bawaan ".env". install_cmd kini boleh berisi larik JSON berisi beberapa perintah setup.
ALTER TABLE vm_tasks ADD COLUMN env_file TEXT;
