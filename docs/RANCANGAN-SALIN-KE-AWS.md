# Rancangan: tombol "Salin ke AWS" di Panel VM

## Petunjuk untuk agent

- Kerjakan di source code **panel VM rumah**. Ikuti pola, pustaka, dan struktur yang sudah ada di sana.
- Pelajari dulu kodenya, lalu **ajukan rencana sebelum mengubah apa pun**.
- Situs client di CT sedang berjalan: dari panel hanya boleh operasi **baca** terhadap CT.
- Jangan deploy atau restart layanan produksi tanpa persetujuan pemilik.
- Jangan menulis IP, token, password, atau kunci asli di repo.
- Latar infrastruktur ada di `ALUR-MIGRASI-CT.md`.

## 1. Tujuan

Admin menekan satu tombol pada sebuah situs, lalu salinan situs itu (berkas, `.env`, database) siap di server cadangan AWS. Dipakai sebelum server rumah dimatikan untuk perbaikan.

Ini **salinan**, bukan pemindahan: situs di rumah tetap jalan dan tombol boleh ditekan berulang. Pengalihan DNS **tidak** termasuk; itu dilakukan dari panel AWS supaya tetap bisa saat rumah mati.

## 2. Lingkungan

| Hal | Rumah | AWS |
|---|---|---|
| Susunan | Proxmox, satu CT per situs, NPM di depan | Satu instance, semua situs berbagi Nginx 80/443, dipilah menurut domain |
| Web server | Nginx atau Apache di CT | Nginx |
| PHP | Berbeda per CT | 8.5 (versi lain dipasang bila diperlukan) |
| Database | MySQL/MariaDB | MariaDB 11.8 |
| Node.js | Per CT | 22 |
| Folder situs | Sesuai menu *Website* | `/var/www/sites/<name>` |

## 3. Alur data

```
CT situs ◄──SSH (LAN, seperti biasa)── VM panel ──SSH lewat Tailscale──► AWS
              tar, .env, dump           (penyalur)      perintah terbatas
```

- CT **tidak** dipasangi Tailscale dan **tidak** memegang kunci ke AWS.
- Data dialirkan (stream) lewat VM panel tanpa disimpan di disk panel.
- VM panel harus punya Tailscale di akun (tailnet) yang sama dengan server AWS.

## 4. Koneksi ke AWS

- Panel membuat kunci SSH ed25519 khusus (berkas izin 600, tidak pernah dikirim ke browser).
- Public key diserahkan ke proyek AWS untuk dipasang dengan `restrict,command=...`, sehingga kunci itu **hanya** bisa menjalankan perintah di bagian 5.
- Host key AWS diverifikasi: tampilkan fingerprint, admin menyetujui. Jangan memakai `StrictHostKeyChecking=no`.
- Gunakan `BatchMode=yes`, `ConnectTimeout`, dan `ServerAliveInterval` supaya job tidak menggantung.
- Halaman pengaturan (khusus admin): host AWS (IP Tailscale), user (bawaan `ubuntu`), *Buat kunci*, tampilkan public key, *Tes koneksi* (memanggil `status`).

## 5. Kontrak perintah di sisi AWS

> **Status: sisi penerima belum dibuat.** Dikerjakan di proyek AWS. Selama belum ada, uji memakai tiruan di bagian 11.

Bentuk panggilan: `ssh -i <kunci> <user>@<host-aws> <perintah> [<job>]`. Masukan lewat stdin. Keluaran **satu baris JSON** di stdout. Exit code bukan 0 bila gagal.

```json
{"ok":true}
{"ok":false,"code":"MODE_AKTIF","error":"AWS sedang melayani pengunjung"}
```

| Perintah | stdin | Hasil bila sukses |
|---|---|---|
| `status` | - | `mode`, `disk_free`, `php_versions`, `db_engine`, `sites` |
| `mulai` | manifest JSON | `job`, `warnings` |
| `kirim-berkas <job>` | tar.gz | `bytes` |
| `kirim-env <job>` | isi `.env` | - |
| `kirim-db <job>` | dump `.sql.gz` | `bytes` |
| `terapkan <job>` | - | `http_status`, `ssl`, `port`, `warnings` |
| `batal <job>` | - | - |

`job` berbentuk 16 karakter heksadesimal. Job yang tidak diterapkan dihapus otomatis setelah 24 jam. Batas 2 GB per kiriman.

| `code` | Arti |
|---|---|
| `MODE_AKTIF` | AWS sedang melayani pengunjung |
| `SIBUK` | Masih ada job untuk situs ini |
| `MANIFEST_SALAH` | Isian manifest tidak valid, atau domain dipakai situs lain |
| `PHP_TIDAK_ADA` | Versi PHP belum terpasang di AWS |
| `DISK_PENUH` | Sisa disk tidak cukup |
| `JOB_TIDAK_ADA` | Job salah atau kedaluwarsa |
| `DATA_RUSAK` | Arsip atau dump terpotong |
| `IMPORT_GAGAL` | Database menolak dump |
| `GAGAL` | Galat lain |

Contoh `status`:

```json
{"ok":true,"mode":"standby","disk_free":8000000000,"php_versions":["8.5"],
 "db_engine":"mariadb 11.8","sites":[{"name":"toko","domains":["contoh.com"]}]}
```

Manifest untuk `mulai`:

```json
{"name":"toko","domains":["contoh.com","www.contoh.com"],
 "type":"laravel","docroot":"public","php":"8.3","start":"","workers":true,
 "database":{"name":"toko_db","engine":"mysql 8.0","copy":true},
 "size":250000000}
```

| Field | Aturan |
|---|---|
| `name` | `^[a-z0-9][a-z0-9-]{0,30}$`, tetap sama untuk setiap salinan |
| `domains` | Domain lengkap. Ini yang dipakai Nginx AWS untuk memilih situs |
| `type` | `laravel`, `php`, `node`, `static` |
| `docroot` | Relatif terhadap folder proyek: `""` atau mis. `"public"` |
| `start` | Wajib untuk `node`, mis. `npm start` |
| `workers` | `true` bila queue/scheduler Laravel harus jalan saat AWS aktif |
| `database` | `null` bila situs tidak memakai database |
| `database.copy` | `false` bila database disiapkan tetapi datanya diisi manual |
| `database.user`, `database.password` | Hanya bila kredensial tidak ada di `.env` (mis. `config.php`) |
| `size` | Perkiraan byte berkas dan database, untuk memeriksa disk |

Perilaku yang dijamin penerima:

- Kiriman masuk ke tempat sementara. Salinan lama baru diganti saat `terapkan`, dan tetap utuh bila gagal.
- `mulai` dan `terapkan` ditolak bila `mode` = `aktif`.
- `terapkan` membuat situs dan database bila belum ada, mengganti `DB_*` di `.env` agar menunjuk ke database AWS, menjalankan `npm ci` untuk Node, lalu mengetes situs.
- Dengan `database.copy` = `false`, data database di AWS tidak disentuh.

## 6. Tahapan di panel saat tombol ditekan

Berjalan sebagai **job di latar belakang**, satu job per situs, dengan status per langkah. Menutup browser tidak menghentikan job.

1. **Periksa:** panggil `status`. Hentikan bila `mode` = `aktif`, versi PHP tidak tersedia, atau disk kurang dari 2 kali ukuran situs.
2. **Baca situs:** domain, folder proyek, document root, jenis, dan versi PHP dari data menu *Website*. Baca `.env` dari CT bila ada.
3. **Dialog konfirmasi:** tampilkan hasil bacaan dan ukuran. Pilihan database terisi otomatis dari `.env`, bisa diganti dari daftar database di CT, atau "Tanpa database", atau "Siapkan tetapi isi manual". Simpan pilihan per situs.
4. **`mulai`** dengan manifest.
5. **Berkas:** alirkan dari CT ke `kirim-berkas`.
6. **`.env`:** alirkan ke `kirim-env` (lewati bila tidak ada).
7. **Database:** alirkan dump ke `kirim-db` (hanya bila `copy` = `true`).
8. **`terapkan`**, hanya bila semua langkah sebelumnya sukses. Bila tidak, panggil `batal`.
9. **Laporan:** status HTTP, SSL, dan peringatan.

Jangan menganggap situs tanpa `.env` pasti tanpa database. Situs tanpa database hanya menyalin berkas (SQLite ikut sebagai berkas).

### Perintah di CT

Berkas, dijalankan dari **folder proyek** (bukan folder `public`):

```bash
tar -C "$SITE_DIR" -czf - \
  --exclude=./.env --exclude=./.git --exclude=node_modules --exclude=./public/storage \
  --exclude='./storage/logs/*' --exclude='./storage/framework/cache/*' \
  --exclude='./storage/framework/sessions/*' --exclude='./storage/framework/views/*' \
  --exclude=./storage/framework/down --exclude='./bootstrap/cache/*.php' .
```

`vendor` dan `public/build` ikut disalin.

Database:

```bash
set -o pipefail
mysqldump --single-transaction --quick --routines --triggers "$DB_NAME" | gzip
```

- Pakai `mariadb-dump` bila tersedia. Sebut satu nama database, **tanpa** `--databases`.
- Jangan menambah `--compact` atau `--skip-comments`; penerima memeriksa baris penutup `Dump completed`.
- Password lewat `--defaults-extra-file` sementara (izin 600, dihapus setelahnya) atau `MYSQL_PWD`, **bukan** argumen perintah.
- Bila `DB_HOST` bukan lokal, dump dari host tersebut.

### Mengalirkan antar dua SSH

Jalankan dua proses `ssh` dan hubungkan (di Node.js: `stream.pipeline`). **Periksa exit code keduanya** dan JSON dari AWS: dump yang gagal di tengah tidak boleh dilaporkan sukses. Gunakan array argumen, jangan merangkai string shell dari nama situs, path, atau nama database. Validasi path proyek sebelum dipakai.

### Peringatan yang harus dideteksi

- **Node.js dengan port tetap** (mis. `listen(3000)`): AWS memberi port lewat variabel `PORT`.
- **Apache di CT:** AWS memakai Nginx, `.htaccess` diabaikan. Peringatkan bila ada `.htaccess` selain bawaan Laravel.
- **Laravel tanpa folder `vendor`.**
- **User database `root`** di `config.php`: tidak akan bisa dipakai di AWS.

## 7. Jalur manual bila database gagal

Tombol salin tidak boleh buntu karena database.

- Bila langkah database gagal, job berhenti dan tawarkan **Salin tanpa data database** (`copy` = `false`).
- Sediakan tombol **Unduh dump** (`.sql.gz`, khusus admin), dialirkan langsung ke browser tanpa disimpan di folder web.
- Admin lalu mengimpornya lewat menu **Database** di panel AWS. Tampilkan petunjuk singkat ini di layar galat.

## 8. Tampilan

- Menu *Website*: tombol **Salin ke AWS** dan teks "Terakhir disalin: <waktu>, sukses/gagal". Hanya untuk admin.
- Daftar langkah dengan status (menunggu, berjalan, sukses, gagal), jumlah byte terkirim, dan pesan galat langkah yang gagal.
- Bila `ssl` = `false`, tampilkan: "Pasang Cloudflare Origin Certificate di panel AWS".
- Ringan: tidak perlu pustaka baru.

## 9. Keamanan

- Pemeriksaan admin dilakukan **di server** untuk setiap endpoint, bukan hanya menyembunyikan tombol. Sertakan CSRF dan audit log (siapa, situs, hasil).
- Isi `.env`, password database, dan kunci tidak boleh muncul di log, audit, pesan galat, atau browser.
- ACL Tailscale (diatur pemilik): VM panel boleh ke AWS port 22; AWS tidak boleh memulai koneksi ke perangkat rumah.

## 10. Kriteria selesai

- [ ] Non-admin mendapat 403 di semua endpoint fitur ini.
- [ ] Salinan pertama membuat situs; salinan kedua memperbaruinya tanpa duplikat.
- [ ] Situs tanpa database tersalin tanpa galat.
- [ ] Dump atau tar yang gagal membuat `terapkan` tidak dipanggil.
- [ ] `MODE_AKTIF` menampilkan pesan yang jelas.
- [ ] Dua klik beruntun tidak menghasilkan dua job untuk situs yang sama.
- [ ] Tidak ada rahasia di log.
- [ ] Diuji dengan satu situs tidak penting sebelum situs client.

## 11. Tiruan penerima untuk pengembangan

Simpan sebagai `fake-aws.js` dan panggil sebagai pengganti `ssh ... <perintah>`. `FAIL=kirim-db` mensimulasikan kegagalan.

```js
#!/usr/bin/env node
const [cmd] = process.argv.slice(2);
let bytes = 0;
process.stdin.on('data', (c) => (bytes += c.length));
process.stdin.on('end', () => {
  if (process.env.FAIL === cmd) {
    console.log(JSON.stringify({ ok: false, code: 'GAGAL', error: 'simulasi' }));
    process.exit(1);
  }
  const reply = {
    status: { mode: process.env.MODE || 'standby', disk_free: 8e9, php_versions: ['8.5'], db_engine: 'mariadb 11.8', sites: [] },
    mulai: { job: '0123456789abcdef', warnings: [] },
    terapkan: { http_status: 200, ssl: false, port: 8001, warnings: [] },
  }[cmd] || { bytes };
  console.log(JSON.stringify({ ok: true, ...reply }));
});
```

Untuk perintah tanpa masukan, tutup stdin proses tersebut.

## 12. Tahap berikutnya (jangan dikerjakan dulu)

1. Jadwal salin otomatis tiap malam, untuk kasus rumah mati mendadak.
2. Tombol **Tarik dari AWS** untuk mengembalikan data setelah perbaikan.

## 13. Belum diketahui

- Database rumah MySQL asli atau MariaDB (`mysql --version`). Bila MySQL 8, sisi AWS perlu disamakan sebelum fitur *Tarik dari AWS*.
- Versi PHP tiap CT (`php -v`).
- Ukuran tiap situs (`du -sh`). Disk AWS terbatas.
- Situs dengan lebih dari satu database atau PostgreSQL belum dicakup.

## 14. Status implementasi di panel

Sisi panel sudah dikerjakan: pengaturan koneksi (Admin > Server AWS), dialog dan tombol di menu Website, job penyalin, unduh dump manual, audit, dan test dengan penerima tiruan (`test/fakeAws.ts`, `test/awscopy.test.ts`). Penerima di AWS dan pengujian dengan CT/AWS nyata belum ada. Catatan pemakaian dan perbedaan dari rancangan ada di `DEPLOY.md` bagian "Salin ke AWS". Ringkasnya:

- Koneksi memakai `ssh2` (bukan proses `ssh`); host key disetujui admin.
- Dump database lewat driver database panel (root socket di CT), bukan kredensial `.env`; `database.user/password` hanya bila admin mengisinya.
- Aplikasi Python dan PostgreSQL belum didukung kontrak, dialog memberi peringatan.
- Tahap berikutnya (bagian 12: jadwal otomatis dan "Tarik dari AWS") belum dikerjakan.

