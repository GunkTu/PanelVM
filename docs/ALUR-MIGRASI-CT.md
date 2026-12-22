# Alur Sistem dan Migrasi 1 CT

Dokumen ini menjelaskan perjalanan sebuah situs dari **CT** sampai **online lewat Cloudflare**, lalu langkah memindahkan satu server/situs ke satu CT baru. Tujuannya agar pemilik paham tiap komponen dan tahu harus memeriksa di mana saat ada masalah.

Nilai yang berbeda di tiap lingkungan ditulis sebagai `<PLACEHOLDER>`. Isi tabel di bagian 2 dan simpan di tempat pribadi. **Jangan menulis IP publik atau token asli di repo.**

Hal yang belum terbukti di lingkungan nyata ditandai **[belum diuji]**.

---

## 1. Gambaran besar

Ada **dua jalur yang terpisah**. Banyak kebingungan muncul karena keduanya tercampur.

**Jalur A: jalur pengunjung (trafik web)**

```
Pengunjung (browser)
      │  https://situs-client.com
      ▼
┌──────────────┐  DNS A record (awan oranye) menunjuk ke IP publik kita.
│  Cloudflare  │  Menyembunyikan IP asli, menyediakan SSL, cache, dan perisai DDoS.
└──────┬───────┘
       │  https (443) ke <IP-PUBLIK>
       ▼
┌──────────────┐  Router/MikroTik: port-forward 80 dan 443 ke NPM.
│  IP publik   │  Idealnya hanya menerima dari IP Cloudflare.
└──────┬───────┘
       ▼
┌──────────────┐  Nginx Proxy Manager: mengakhiri SSL (Let's Encrypt),
│     NPM      │  lalu meneruskan ke CT sesuai domain (proxy host).
└──────┬───────┘
       │  http (80) ke <IP-CT>:80  (jaringan lokal, tanpa SSL)
       ▼
┌──────────────┐  Nginx/Apache di dalam CT memilih situs menurut header Host,
│      CT      │  lalu meneruskan ke PHP-FPM, atau ke aplikasi Node/Python
│              │  di 127.0.0.1:<port>.
└──────────────┘
```

**Jalur B: jalur kelola (panel)**

```
Admin / client (browser)
      │  https://vm.thegt.my.id
      ▼
 Cloudflare → IP publik → NPM → VM panel (port 3000)
                                    │
                                    │  SSH (port 22), kunci khusus panel
                                    ▼
                                   CT   (terminal, file, database, deploy, monitoring)
```

Poin penting:

- Panel **tidak** ada di jalur pengunjung. Situs tetap online walau panel mati.
- Panel masuk ke CT lewat **SSH**, bukan lewat NPM. Jadi CT harus bisa dijangkau VM panel di port 22, dan sebaiknya hanya dari VM panel.
- Satu CT bisa melayani banyak domain. Tiap domain adalah satu *proxy host* di NPM yang menunjuk ke `<IP-CT>:80`, dan satu situs di menu **Website** panel.

**Alternatif tanpa NPM dan IP publik: Cloudflare Tunnel** (lihat bagian 7). CT menghubungi Cloudflare sendiri dari dalam, jadi tidak perlu port-forward.

---

## 2. Lembar isian (isi sebelum mulai)

| Item | Nilai Anda |
|---|---|
| Domain situs | `<DOMAIN>` |
| IP publik | `<IP-PUBLIK>` |
| IP NPM (lokal) | `<IP-NPM>` |
| IP CT baru | `<IP-CT>` |
| IP VM panel | `<IP-PANEL>` |
| ID CT di Proxmox | `<CTID>` |
| Server lama (asal migrasi), bila ada | `<IP-LAMA>` |

---

## 3. Peran tiap komponen

| Komponen | Tugas | Kalau bermasalah |
|---|---|---|
| **Cloudflare** | DNS, proxy awan oranye, SSL ke pengunjung, cache, perlindungan | Error 52x muncul di halaman berlogo Cloudflare. |
| **IP publik + router** | Meneruskan port 80/443 dari internet ke NPM | Cloudflare tidak bisa menjangkau asal: error 521/522. |
| **NPM** | Sertifikat SSL, memilih tujuan menurut domain | "502 Bad Gateway" dari NPM. |
| **CT** | Menjalankan Nginx/Apache, PHP-FPM, database, aplikasi | "Welcome to nginx", 404, 500 dari aplikasi. |
| **Panel** | Mengelola CT lewat SSH (tidak ikut melayani pengunjung) | Menu tidak bisa dibuka, tetapi situs tetap hidup. |
| **Proxmox** | Menjalankan CT/VM | CT mati: NPM 502, panel menandai VM offline. |

**Cara cepat menentukan lokasi masalah:** lihat siapa yang menampilkan halaman error.

- Halaman berlogo **Cloudflare** (520-526): masalah di antara Cloudflare dan IP publik/NPM.
- Halaman putih bertuliskan **502 Bad Gateway** gaya Nginx: NPM tidak bisa menjangkau CT.
- Halaman **Welcome to nginx** atau 404: trafik sudah sampai CT, tetapi Host tidak cocok dengan situs mana pun.
- Error dari aplikasi (500, halaman Laravel): trafik sampai ke aplikasi, periksa log aplikasi.

---

## 4. Alur satu permintaan, langkah demi langkah

1. Browser mencari DNS `<DOMAIN>`. Karena awan oranye, jawabannya IP **Cloudflare**, bukan IP kita.
2. Browser membuka koneksi https ke Cloudflare. Sertifikat yang dilihat pengunjung milik Cloudflare.
3. Cloudflare membuka koneksi ke `<IP-PUBLIK>:443` (mode SSL **Full (strict)**, lihat bagian 5 langkah 7).
4. Router meneruskan port 443 ke `<IP-NPM>`.
5. NPM mencocokkan nama domain dengan *proxy host*, mengakhiri SSL dengan sertifikat Let's Encrypt, lalu meneruskan **http** ke `<IP-CT>:80` dengan header `Host: <DOMAIN>` dan `X-Forwarded-For`.
6. Nginx di CT memilih blok `server` yang `server_name`-nya sama dengan Host. Bila tidak ada yang cocok, yang menjawab server bawaan ("Welcome to nginx").
7. Nginx menjalankan PHP-FPM (soket lokal), atau meneruskan ke aplikasi Node/Python di `127.0.0.1:<port>`, atau menyajikan berkas statis.
8. Jawaban kembali lewat jalur yang sama.

**IP pengunjung asli** menempuh perjalanan lewat header. Lihat bagian 6 langkah 8, karena di susunan Cloudflare + NPM ini diperlukan pengaturan tambahan.

---

## 5. Langkah migrasi satu CT

Urutan ini aman karena **DNS/NPM diubah paling akhir**. Selama langkah 1-6, situs lama (bila ada) tetap melayani pengunjung.

### Langkah 0: persiapan (sehari sebelumnya)

- Backup server lama: berkas situs, dump database, dan berkas `.env`.
- Turunkan **TTL** DNS domain di Cloudflare ke 2-5 menit bila A record akan diganti. Record awan oranye sebenarnya selalu "Auto", jadi langkah ini penting hanya untuk record abu-abu.
- Catat konfigurasi yang dipakai situs lama: versi PHP, ekstensi, database yang dipakai, cron/worker, ukuran upload.

### Langkah 1: buat CT

- Dari panel: Admin > Proxmox > **Buat CT** (Debian/Ubuntu dari template resmi). Atau buat manual di Proxmox.
- Beri IP tetap di jaringan yang sama dengan NPM, atau yang bisa dijangkau NPM. Catat sebagai `<IP-CT>`.
- Pastikan CT bisa keluar ke internet (untuk `apt`).

### Langkah 2: daftarkan CT ke panel

- Kelola VM > Tambah VM (bila dibuat dari panel, ini otomatis).
- Pasang public key panel di `authorized_keys`, pindai host key, cocokkan fingerprint, lalu setujui.
- Tes koneksi, lalu hubungkan ke client pemilik.

### Langkah 3: pasang perangkat lunak

Menu **Aplikasi**, pilih sesuai kebutuhan situs:

- Web server: **Nginx atau Apache** (salah satu).
- PHP-FPM dengan versi yang sama seperti server lama, plus Composer bila Laravel.
- Database: MariaDB/MySQL atau PostgreSQL.
- Alat dasar (`unzip`, `zip`, `curl`) dan `cron` bila ada jadwal.

### Langkah 4: pindahkan data

1. **Berkas situs:** menu Website, Deploy dari arsip, atau dari URL (VM mengunduh langsung), atau Git.
2. **Database:** menu Database, buat database dan user, lalu **Import** file `.sql` dari server lama. File `.sql` dipindai peringatan perintah berbahaya sebelum diunggah.
3. **`.env`:** isi lewat tombol *Siapkan database* (mengisi `DB_*`), lalu periksa `APP_URL` dan kunci lain secara manual.
4. **Jadwal dan worker:** buat ulang di menu Jadwal & Worker.
5. **Folder dokumen:** pastikan benar (Laravel: `public`). Pakai tombol *Folder dokumen*.

### Langkah 5: uji CT langsung sebelum menyentuh DNS

Jangan mengubah DNS dulu. Buktikan CT sudah sehat:

- Dari VM panel atau komputer di LAN yang sama:
  ```
  curl -I -H "Host: <DOMAIN>" http://<IP-CT>/
  ```
  Harus mendapat status 200/301/302 dari situs yang benar, **bukan** halaman "Welcome to nginx".
- Atau pakai **Preview Web** di panel untuk melihat situs lewat alamat sementara (isi kolom *Host situs* bila Nginx di port 80).
- Cek log situs di halaman Statistik Web bila ada error.

### Langkah 6: siapkan NPM (belum dialihkan)

Di NPM, **Proxy Hosts > Add Proxy Host**:

| Kolom | Isi |
|---|---|
| Domain Names | `<DOMAIN>` (dan `www.<DOMAIN>` bila dipakai) |
| Scheme | `http` |
| Forward Hostname / IP | `<IP-CT>` |
| Forward Port | `80` (atau `3001-3999` bila langsung ke aplikasi, tetapi lebih rapi lewat Nginx di port 80) |
| Block Common Exploits | aktif |
| Websockets Support | aktif bila aplikasi memakai WebSocket |

Tab **SSL**: minta sertifikat Let's Encrypt, aktifkan **Force SSL** dan **HTTP/2**. Untuk domain yang DNS-nya di Cloudflare, lebih andal memakai **DNS Challenge** dengan API token Cloudflare (izin Zone.DNS edit khusus zona itu), karena tidak bergantung pada kondisi port 80. **[belum diuji]**

Port 81 NPM (antarmuka admin) **tidak boleh** diteruskan ke internet.

### Langkah 7: atur Cloudflare

- **SSL/TLS > Overview:** mode **Full (strict)**. Dengan sertifikat Let's Encrypt valid di NPM, ini mode yang benar.
  - Jangan pakai **Flexible** bersama Force SSL di NPM: itu penyebab klasik `ERR_TOO_MANY_REDIRECTS`.
- **DNS:** record `A` untuk `<DOMAIN>` ke `<IP-PUBLIK>`, **awan oranye (Proxied)**.
- Bila situs lama berada di balik IP publik yang sama: tidak perlu mengubah DNS sama sekali. Cukup arahkan proxy host NPM ke `<IP-CT>` (lihat langkah 9).

### Langkah 8: IP asli pengunjung (penting untuk Statistik Web dan log)

Di susunan **Cloudflare, lalu NPM, lalu CT**, header `X-Forwarded-For` yang sampai ke CT berisi `IP-pengunjung, IP-edge-Cloudflare`. Konfigurasi Nginx buatan panel hanya mempercayai jaringan privat, sehingga IP yang tercatat bisa jadi **IP edge Cloudflare**, bukan IP pengunjung. **[belum diuji di susunan Anda]**

Perbaikan yang disarankan ada di **NPM** (bukan di CT): minta NPM membaca IP asli dari header `CF-Connecting-IP`, hanya bila koneksi datang dari IP Cloudflare. NPM menyediakan berkas konfigurasi kustom (mis. `/data/nginx/custom/http_top.conf`; periksa dokumentasi NPM versi Anda) yang berisi:

```
# Daftar resmi: https://www.cloudflare.com/ips-v4 dan https://www.cloudflare.com/ips-v6
# (salin SEMUA rentang ke baris set_real_ip_from, dan perbarui bila Cloudflare mengubahnya)
set_real_ip_from <rentang-cloudflare-1>;
set_real_ip_from <rentang-cloudflare-2>;
real_ip_header CF-Connecting-IP;
real_ip_recursive on;
```

Setelah itu NPM meneruskan IP pengunjung yang benar ke CT, dan konfigurasi Nginx/Apache buatan panel di CT sudah cukup. Verifikasi: kunjungi situs dari ponsel (data seluler), lalu lihat IP teratas di halaman **Statistik Web**. Bila yang tampil IP Cloudflare atau IP lokal, ulangi pemeriksaan di NPM.

Keamanan terkait: `CF-Connecting-IP` hanya aman dipercaya bila koneksi **pasti** datang dari Cloudflare. Karena itu langkah 10 (membatasi port 443 ke IP Cloudflare) bukan sekadar tambahan.

### Langkah 9: cutover (pengalihan)

Pilih satu sesuai keadaan:

- **Situs baru atau domain baru:** buat record DNS di Cloudflare (langkah 7). Selesai.
- **Domain sudah online di server lama, di balik IP publik/NPM yang sama:** ubah **Forward Hostname/IP** proxy host dari `<IP-LAMA>` ke `<IP-CT>`. Efeknya seketika dan tidak bergantung pada DNS.
- **Domain di server lama dengan IP publik berbeda:** ubah record `A` ke `<IP-PUBLIK>`. Dengan awan oranye, perubahan umumnya cepat di sisi Cloudflare.

Lakukan di jam sepi. Bila situs menerima data baru terus-menerus (pesanan, komentar), hentikan penulisan di server lama sebentar, ekspor database sekali lagi, impor ke CT, lalu alihkan.

### Langkah 10: kunci (hardening) setelah berhasil

- Router: port 80/443 ke NPM hanya dari **rentang IP Cloudflare**. Tanpa ini, orang bisa menembak IP publik langsung dan melewati perlindungan Cloudflare.
- Jangan teruskan port database (3306/5432), SSH CT, atau port 81 NPM ke internet.
- CT: izinkan SSH (22) hanya dari `<IP-PANEL>`, dan web (80) hanya dari `<IP-NPM>` bila memungkinkan.
- Uji dari **dalam CT**: CT tidak boleh menjangkau VM panel (`<IP-PANEL>:3000`), port 8006 Proxmox, maupun SSH host Proxmox (lihat `docs/DEPLOY.md` bagian Firewall).
- `TRUST_PROXY` di panel berisi IP NPM, bukan `true`.
- Snapshot CT di Proxmox setelah semuanya berjalan, dan jadwalkan backup rutin.

### Rollback

Karena server lama tidak disentuh sampai cutover, kembali ke keadaan semula cukup dengan:

- mengembalikan **Forward Hostname/IP** proxy host ke `<IP-LAMA>`, atau
- mengembalikan record `A` Cloudflare ke IP lama.

Simpan server lama minimal beberapa hari setelah cutover.

---

## 6. Ringkasan: apa yang diubah di mana

| Lokasi | Perubahan | Langkah |
|---|---|---|
| Proxmox / Panel | Buat CT, daftarkan, pasang aplikasi, pindah data | 1-5 |
| NPM | Proxy host + SSL + (kustom) IP asli Cloudflare | 6, 8 |
| Cloudflare | Mode SSL Full (strict), DNS Proxied | 7 |
| Router | Port-forward 80/443 ke NPM, batasi ke IP Cloudflare | 10 |
| CT | Dikelola dari panel, tidak perlu diedit manual | 3-4 |

---

## 7. Alternatif: Cloudflare Tunnel (tanpa NPM dan tanpa IP publik)

Cocok bila IP publik tidak tersedia, atau client ingin online tanpa membuka port.

```
Pengunjung → Cloudflare ⇄ (koneksi keluar dari CT) cloudflared di dalam CT → Nginx CT:80
```

- Tidak perlu port-forward, NPM, maupun sertifikat Let's Encrypt (SSL diurus Cloudflare).
- Dikelola dari panel: menu **Cloudflare Tunnel** pada VM tersebut. Panel memasang `cloudflared`, lalu client menempelkan **token** dari dashboard Cloudflare. Token disimpan di VM berizin 600, tidak dikembalikan ke browser, dan tidak masuk log maupun audit.
- Di dashboard Cloudflare (tab Public Hostname), arahkan domain ke `http://localhost:80`. Domain yang sama harus ada di menu **Website**.
- Konfigurasi Nginx/Apache buatan panel mempercayai `X-Forwarded-For` dari `127.0.0.0/8` dan jaringan privat, jadi IP pengunjung asli tercatat di jalur ini.
- Detail: bagian "Cloudflare Tunnel untuk situs client" di `docs/DEPLOY.md`. **[belum diuji di VM nyata]**

**Memilih jalur:**

| | NPM + IP publik | Cloudflare Tunnel |
|---|---|---|
| Butuh IP publik dan port-forward | Ya | Tidak |
| Butuh NPM | Ya | Tidak |
| Ada titik masuk yang terbuka di router | Ya (80/443) | Tidak ada |
| Kontrol sertifikat | Di NPM | Di Cloudflare |
| Cocok untuk banyak domain di satu CT | Ya | Ya |

---

## 8. Tabel penyebab error yang sering muncul

| Gejala | Biasanya berarti | Periksa |
|---|---|---|
| **521** Web server is down | Cloudflare tidak bisa terhubung ke IP publik | Port-forward 443, firewall router, NPM hidup, `<IP-PUBLIK>` di DNS benar |
| **522** Connection timed out | Paket Cloudflare tidak dibalas | Router memblokir IP Cloudflare, NPM tidak merespons |
| **525** SSL handshake failed | Cloudflare tidak bisa berjabat SSL dengan NPM | Proxy host belum punya SSL, atau domain tidak cocok dengan sertifikat |
| **526** Invalid SSL certificate | Mode Full (strict), sertifikat NPM tidak valid | Sertifikat Let's Encrypt kedaluwarsa atau salah domain |
| **520** Unknown error | Asal menjawab tidak lazim | Log NPM dan Nginx CT |
| **502 Bad Gateway** (halaman Nginx/NPM) | NPM tidak bisa menjangkau CT | CT hidup? Nginx CT berjalan di port 80? IP dan port di proxy host benar? Firewall CT? |
| **ERR_TOO_MANY_REDIRECTS** | Cloudflare Flexible bertabrakan dengan Force SSL | Ubah mode ke Full (strict) |
| **Welcome to nginx** | Host tidak cocok dengan situs di CT | Domain di menu Website sama persis? Gunakan *Jadikan situs utama* bila perlu |
| **413** Request Entity Too Large | Batas unggah (Cloudflare gratis 100 MB, Nginx `client_max_body_size`) | Pakai Unggah > Dari URL untuk file besar |
| IP di log/Statistik Web adalah IP lokal atau Cloudflare | IP asli tidak diteruskan | Bagian 5 langkah 8 |
| Panel menandai CT offline tetapi situs hidup | Jalur SSH panel ke CT terblokir | Firewall CT port 22 dari `<IP-PANEL>` |

---

## 9. Yang belum terbukti di lingkungan nyata

- Pengaturan IP asli Cloudflare di NPM (bagian 5 langkah 8): arah penyelesaiannya benar secara teori, tetapi belum dicoba di NPM Anda. Verifikasi dengan kunjungan dari data seluler.
- Sertifikat Let's Encrypt lewat DNS Challenge Cloudflare di NPM.
- Pembatasan 80/443 hanya untuk IP Cloudflare di router (cara pengaturannya tergantung perangkat).
- Cloudflare Tunnel dari dalam CT (instal, token, dan layanan systemd).
- Seluruh alur ini diuji hanya sebagian lewat SSH/Proxmox tiruan; satu situs percobaan sebaiknya dimigrasikan penuh dulu sebelum situs penting.
