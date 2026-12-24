# Prompt untuk agen server AWS: perintah "tarik" di penerima

Tempel seluruh isi di bawah garis ini ke agen yang mengurus server AWS. Dokumen ini berdiri sendiri: kontraknya ada di dalamnya, dan sisi panel rumah sudah dibuat mengikuti kontrak yang sama persis.

---

## Tugas

Kamu mengurus server AWS (penerima `panel/terima.py` dan panel AWS). Panel VM di rumah sudah bisa **menyalin** situs ke AWS lewat perintah baku `status`, `mulai`, `kirim-berkas`, `kirim-env`, `kirim-db`, `terapkan`, `batal`. Sekarang panel perlu arah sebaliknya: **menarik** data terbaru dari AWS ke server rumah setelah perbaikan selesai, saat sebuah situs sedang dialihkan ke AWS dan client menambah data (pesanan, pendaftaran, unggahan) selama itu.

Pekerjaanmu: tambahkan **enam perintah baru** ke penerima, perluas `status` dengan satu field, perbarui `restrict,command` / daftar perintah yang diizinkan, tambahkan tes, dan perbarui dokumen kontrakmu (bagian 5 `RANCANGAN-SALIN-KE-AWS.md`) dengan isi kontrak di bawah.

Ini bukan sinkron dua arah. AWS adalah sumber kebenaran selama DNS situs itu menunjuk ke AWS, dan panel rumah akan **menimpa** database rumah dengan dump dari AWS (setelah membuat cadangannya). Kamu hanya perlu menyediakan data dan mekanisme pembekuan; semua keputusan dan penimpaan di rumah dikerjakan panel.

## Aturan (jangan dilanggar)

1. **Jangan ubah perintah lama.** `status`, `mulai`, `kirim-berkas`, `kirim-env`, `kirim-db`, `terapkan`, `batal` dan format JSON-nya harus berperilaku persis seperti sekarang. Satu-satunya perubahan pada perintah lama: `status` mendapat field `frozen` per situs (lihat bagian "Perubahan pada status").
2. **Perintah tarik tidak boleh mengubah data situs.** Satu-satunya efek sampingnya adalah **membekukan** situs (mode pemeliharaan), dan hanya bila diminta. Dump database dan arsip berkas dibuat dengan cara baca-saja.
3. **Jangan percaya masukan.** Semua isian JSON divalidasi ketat (regex di bawah). Id job tetap 16 heksadesimal. Satu-satunya argumen dinamis di baris perintah adalah id job; nama situs dan path selalu lewat stdin JSON, tidak pernah lewat argumen shell. Jangan membangun perintah shell dengan menggabungkan string dari masukan: pakai daftar argumen (`subprocess.run([...])`, tanpa `shell=True`).
4. **Perintah baru harus masuk daftar putih** yang sama dengan perintah lama (kunci panel dipasang `restrict,command=...`). Tidak ada perintah lain yang boleh dijalankan lewat kunci itu.
5. **Jangan tulis rahasia ke log**: password database, isi `.env`, isi dump. Log hanya nama perintah, nama situs, id job, ukuran, dan hasil.
6. Jangan menyentuh panel VM di rumah, CT, Proxmox, atau DNS Cloudflare. Pengalihan DNS tetap dilakukan manusia dari panel AWS (tombol "Kembalikan ke rumah" yang sudah ada).
7. Jujur soal ketidakpastian: bila ada bagian kontrak yang tidak bisa dipenuhi dengan keadaan server AWS sekarang, **jangan diam-diam diubah**. Catat sebagai penyimpangan di laporan balik.

## Kontrak

### Ringkasan

| Perintah | Argumen baris perintah | stdin | Keluaran | Mengubah situs? |
|---|---|---|---|---|
| `tarik-info` | tidak ada | JSON | satu baris JSON di stdout | tidak |
| `tarik-mulai` | tidak ada | JSON | satu baris JSON di stdout | hanya membekukan bila `bekukan: true` |
| `tarik-db <job>` | id job | kosong | **biner** gzip di stdout, trailer JSON di stderr | tidak |
| `tarik-berkas <job>` | id job | kosong | **biner** tar.gz di stdout, trailer JSON di stderr | tidak |
| `tarik-selesai <job>` | id job | kosong | satu baris JSON di stdout | pembekuan tetap |
| `tarik-batal <job>` | id job | kosong | satu baris JSON di stdout | **melepas** pembekuan |

Aturan umum (sama dengan perintah lama):
- Perintah dikirim polos tanpa tanda kutip lewat SSH exec, mis. `tarik-db 0123456789abcdef`. Id job: `^[0-9a-f]{16}$`.
- Balasan JSON: satu baris `{"ok":true,...}` atau `{"ok":false,"code":"KODE","error":"pesan"}`, dan exit code bukan 0 bila `ok` false.
- Nama situs (`situs`) memenuhi `^[a-z0-9][a-z0-9-]{0,30}$`, sama dengan `name` di `status.sites[]`.

### `tarik-info` (pratinjau, tanpa job, hanya baca)

stdin:

```json
{"situs":"toko-contoh-com","paths":["storage/app","public/uploads"],"since":1766000000000}
```

- `paths`: 0 sampai 10 path relatif ke folder situs di AWS. Tiap path adalah **folder ATAU satu berkas biasa** (mis. `storage/app` atau `data/store.php`; situs PHP sederhana sering menyimpan datanya di satu berkas seperti itu, tanpa database). Tiap path: `^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+){0,4}$`, tanpa segmen `..` atau `.`.
- `since`: epoch **milidetik** atau `null`. Bila diisi, hitungan berkas hanya untuk **berkas biasa dengan mtime >= since**.
- Path yang dilarang (jawab `MANIFEST_SALAH`): path yang salah satu segmennya `.git`, `node_modules`, atau `vendor`; path yang segmen pertamanya diawali `.env`; dan path yang sama dengan atau berawalan `bootstrap/cache`, `storage/framework`, atau `storage/logs`. Aturan yang sama dipakai panel (kode di sisi panel menolaknya lebih dulu).

Balasan:

```json
{"ok":true,"situs":{
  "name":"toko-contoh-com","exists":true,"active":true,"frozen":false,
  "db":{"name":"toko_db","engine":"mariadb","version":"10.11.6","bytes":123456,
        "tables":[{"name":"orders","rows":120,"rows_exact":true,"bytes":16384}]},
  "paths":[{"path":"storage/app","exists":true,"files":120,"bytes":5000000,"newest_ms":1766000123000}]
}}
```

- `db` bernilai `null` bila situs tidak punya database di AWS.
- `tables`: paling banyak 500, urut dari yang terbesar. `rows` **tepat** (`COUNT(*)`) untuk tabel dengan ukuran data < 64 MB (`rows_exact: true`); untuk yang lebih besar boleh perkiraan dari `information_schema` (`rows_exact: false`).
- `paths[]` mengikuti urutan permintaan. `exists:false` bila path tidak ada (jumlahnya 0). `newest_ms` = mtime berkas terbaru (atau `null`). Untuk path yang berupa satu berkas: `files` = 1 (atau 0 bila `since` menyaringnya karena mtime-nya lebih lama), `bytes` = ukuran berkas itu, `newest_ms` = mtime-nya.
- Situs tanpa database di AWS: `db: null`. `tarik-mulai` dengan `db:false` tetap berjalan normal.
- Situs tidak ada: `{"ok":false,"code":"SITUS_TIDAK_ADA"}`.

### `tarik-mulai`

stdin:

```json
{"situs":"toko-contoh-com","bekukan":true,"db":true,"paths":["storage/app"],"since":1766000000000}
```

Aturan isian sama dengan `tarik-info`; `bekukan` dan `db` boolean wajib.

Efek:
1. Validasi. Situs tidak ada → `SITUS_TIDAK_ADA`. `db: true` tetapi situs tak punya database → `DB_TIDAK_ADA`. Ada job lain (salin ataupun tarik) untuk situs yang sama → `SIBUK`. Isian salah atau path terlarang → `MANIFEST_SALAH`.
2. Bila `bekukan: true`, **bekukan situs sebelum mengambil data apa pun**: lihat bagian "Pembekuan". Bila gagal membekukan → `BEKU_GAGAL` dan **tidak ada yang berubah** (situs tetap melayani).
3. Buat job (kedaluwarsa 24 jam seperti job lain; satu job per situs).

Balasan:

```json
{"ok":true,"job":"0123456789abcdef","frozen":true,
 "db":{"name":"toko_db","engine":"mariadb","version":"10.11.6","bytes_est":123456},
 "files":{"count":120,"bytes_est":5000000}}
```

`db` null bila `db:false`; `files` selalu ada (0 bila `paths` kosong). `frozen` mencerminkan keadaan nyata, bukan sekadar permintaan.

### `tarik-db <job>` (aliran biner)

- **stdout hanya berisi data**: dump SQL satu database, dikompres gzip. Tidak boleh ada teks lain di stdout.
- Dump: `mysqldump`/`mariadb-dump` (pilih yang terpasang) dengan `--single-transaction --routines --triggers --events --default-character-set=utf8mb4`, **satu nama database tanpa `--databases`/`--all-databases`** (jadi tidak ada `CREATE DATABASE` atau `USE`), `DROP TABLE IF EXISTS` seperti bawaan, dan **tanpa pernyataan GTID** (`--set-gtid-purged=OFF` di MySQL; MariaDB tidak memerlukannya). Tambahkan flag lain yang perlu agar dump bisa dibaca pada MySQL 8 maupun MariaDB bila didukung. Jalankan sebagai root lewat socket seperti perintah lama; jangan taruh password di argumen.
- **stderr**: baris terakhir yang tidak kosong **wajib** berupa trailer JSON:
  - sukses: `{"ok":true,"bytes":N,"sha256":"<hex 64>"}` dengan `bytes` dan `sha256` dari **byte persis yang ditulis ke stdout** (setelah gzip);
  - gagal: `{"ok":false,"code":"DUMP_GAGAL","error":"pesan"}`.
  Baris stderr lain sebelum trailer boleh ada (log), tetapi jangan memuat rahasia.
- Exit code **0** hanya bila sukses. Bila dump gagal di tengah jalan: exit code bukan 0 dan trailer `ok:false`.
- Kode galat: `JOB_TIDAK_ADA`, `DATA_TIDAK_ADA` (job dibuat dengan `db:false`), `DUMP_GAGAL`.
- Boleh dipanggil ulang pada job yang sama (mis. koneksi putus) selama situs masih dibekukan atau job hidup; setiap panggilan membuat dump baru.
- Tidak ada batas waktu di sisi penerima di bawah 3 jam.

### `tarik-berkas <job>` (aliran biner)

- stdout hanya berisi **tar.gz**; stderr berisi trailer yang sama persis dengan `tarik-db`. Kode galat: `JOB_TIDAK_ADA`, `DATA_TIDAK_ADA` (job dibuat dengan `paths` kosong), `TAR_GAGAL`.
- Arsip dibuat dari folder situs di AWS (`-C <folder situs>`), berisi **hanya** path yang diminta di `tarik-mulai`, dengan **nama anggota relatif persis seperti path yang diminta** (misalnya `storage/app/foto/a.jpg`; **tanpa awalan `./`** dan tanpa `/` di depan).
- Bila path yang diminta adalah **satu berkas**, nama anggota arsip persis path itu (mis. `data/store.php`); bila `since` diisi dan mtime berkas lebih lama, arsip kosong yang valid (bukan galat). Berkas yang sedang ditulis aplikasi harus diarsipkan **setelah pembekuan** dan waktu tunggu permintaan berjalan (lihat "Pembekuan"), agar isinya utuh.
- Hanya **berkas biasa dan direktori**. Symlink, hardlink, perangkat, FIFO, dan socket **dilewati** (tidak masuk arsip).
- Bila `since` diisi: hanya berkas dengan mtime >= since (direktori induk boleh ikut). Bila `null`: semua berkas di path itu.
- Tanpa pengaturan kepemilikan khusus (panel mengekstrak sebagai pengguna web di rumah). Tidak perlu menyimpan uid/gid.
- Tar yang mengembalikan peringatan "file changed as we read it" (exit 1) boleh dianggap sukses **hanya** bila situs dibekukan; selain itu gagal.

### `tarik-selesai <job>`

Penarikan berhasil dari sisi panel. Bersihkan job. **Pembekuan tetap berlaku** sampai manusia mengalihkan DNS kembali ke rumah lewat panel AWS (tombol "Kembalikan ke rumah" harus ikut melepas pembekuan dan menjadikan situs standby, atau kamu sediakan cara lain yang jelas). Balasan: `{"ok":true,"frozen":true}` (atau `false` bila memang tidak dibekukan). Idempotent.

### `tarik-batal <job>`

Penarikan gagal atau dibatalkan. **Lepaskan pembekuan** (situs kembali melayani pengunjung di AWS karena DNS masih ke AWS) dan bersihkan job. Balasan: `{"ok":true,"frozen":false}`. **Idempotent**: job yang tidak dikenal tetap dijawab `{"ok":true,"frozen":false}` dan tidak menjadi galat.

### Perubahan pada `status`

Tambahkan satu field per elemen `sites[]`: `"frozen": true|false` (true selama situs dalam pembekuan karena `tarik-mulai`). Field lain tidak berubah. Panel menganggap field yang tidak ada sebagai `false`.

### Kode galat baru

`SITUS_TIDAK_ADA`, `DB_TIDAK_ADA`, `BEKU_GAGAL`, `DUMP_GAGAL`, `TAR_GAGAL`, `DATA_TIDAK_ADA`. Kode lama yang dipakai ulang: `SIBUK`, `MANIFEST_SALAH`, `JOB_TIDAK_ADA`. Pesan `error` jangan memuat rahasia, path internal panjang, atau isi data.

### Pembekuan (mode pemeliharaan)

Tujuan: setelah dump diambil, **tidak ada data baru** yang masuk ke AWS sampai DNS dialihkan, supaya tidak ada yang tertinggal. Yang diminta dari penerima, dengan memakai mekanisme pemeliharaan yang sudah ada di panel AWS bila ada:
- Untuk semua domain situs itu: Nginx menjawab **HTTP 503** dengan header `Retry-After: 300` dan halaman pemeliharaan sederhana (tanpa memuat aplikasi). Situs lain tidak terpengaruh.
- Hentikan worker dan scheduler situs itu (mis. antrean Laravel) agar tidak menulis ke database.
- Tunggu permintaan yang sedang berjalan selesai (sampai 15 detik) **sebelum** mulai dump, lalu dump memakai `--single-transaction`.
- Database tetap berjalan (dump membutuhkannya).
- Keadaan beku harus **bertahan** setelah restart penerima atau server (simpan di disk), dan **tidak** otomatis lepas karena waktu. Hanya `tarik-batal`, tombol "Kembalikan ke rumah" di panel AWS, atau aksi manual admin yang melepasnya. Alasannya: bila lepas sendiri sebelum DNS dialihkan, AWS menerima data baru setelah rumah ditimpa dan data itu hilang.

## Uji penerimaan (jalankan dan laporkan hasilnya)

Buat tes otomatis (atau skrip uji) untuk setiap butir, termasuk kasus gagal:

1. **Daftar putih**: `tarik-info`, `tarik-mulai`, `tarik-db <job>`, `tarik-berkas <job>`, `tarik-selesai <job>`, `tarik-batal <job>` dikenali; perintah di luar daftar, id job bukan 16 heksadesimal, dan argumen tambahan ditolak.
2. **Validasi**: nama situs tidak valid, path berisi `..`, path absolut, `.env`, `.env.production`, `.git`, `a/vendor/b`, `storage/logs`, `bootstrap/cache`, lebih dari 10 path, `since` bukan angka, dan JSON rusak semuanya menghasilkan `MANIFEST_SALAH` tanpa efek samping.
3. **`tarik-info`**: tidak mengubah apa pun (bandingkan keadaan situs sebelum dan sesudah). `rows` tepat untuk tabel kecil. `since` benar-benar menyaring.
4. **`tarik-mulai` + `bekukan:true`**: situs menjawab 503 (cek dengan `curl -H "Host: <domain>" http://127.0.0.1/`), worker berhenti, `status.sites[].frozen` bernilai true, dan keadaan itu bertahan setelah penerima dijalankan ulang.
5. **`tarik-db`**: keluaran adalah gzip yang valid (`gunzip -t`); isinya satu database tanpa `USE` dan `CREATE DATABASE`; trailer `bytes` dan `sha256` cocok dengan `wc -c` dan `sha256sum` atas keluaran stdout; exit code 0. Simulasikan dump gagal (mis. database hilang): exit code bukan 0 dan trailer `ok:false`.
6. **`tarik-berkas`**: nama anggota relatif tanpa `./`; symlink dan hardlink tidak ikut; `since` menyaring; sha256 cocok; path yang tidak ada menghasilkan arsip kosong yang valid (bukan galat). Uji juga path yang berupa **satu berkas** (mis. `data/store.php`), dengan dan tanpa `since`, pada situs yang tidak punya database (`db: null`).
7. **`tarik-batal`** melepas pembekuan dan idempotent; **`tarik-selesai`** mempertahankan pembekuan.
8. **`SIBUK`**: `mulai` (salin) dan `tarik-mulai` untuk situs yang sama tidak bisa jalan bersamaan.
9. **Perintah lama tidak berubah**: jalankan tes yang sudah ada.
10. Tidak ada rahasia di log penerima setelah semua uji di atas.

## Laporan balik (wajib)

Jawab dengan: (a) ringkasan perubahan dan file yang disentuh; (b) hasil tiap butir uji di atas (lulus/gagal, dengan keluaran singkat); (c) **setiap penyimpangan dari kontrak** beserta alasannya; (d) versi dan jenis database di AWS (`mariadb --version`) serta cara kerja tombol "Kembalikan ke rumah" terhadap pembekuan; (e) hal yang belum kamu uji.
