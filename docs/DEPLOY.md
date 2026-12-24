# Deploy

Dokumen ini memisahkan dengan jelas **apa yang sudah teruji** dan **apa yang harus Anda verifikasi di lingkungan nyata** (ditandai **[belum diuji]**). Rangkuman akhir ada di bagian "Yang masih harus diverifikasi".

## Keputusan pemilik yang berlaku

- Domain panel: `vm.thegt.my.id` (`APP_ORIGIN=https://vm.thegt.my.id`).
- IP publik tetap; trafik masuk lewat MikroTik (L2TP) ke Nginx Proxy Manager (NPM).
- Email/SMTP: **tidak dipakai**. Semua notifikasi lewat notification center (akun baru, login perangkat baru, VM offline/online, proses selesai/gagal, aksi berisiko). Variabel `SMTP_*` boleh kosong.
- Retensi audit log: **90 hari** (bawaan), ubah lewat `AUDIT_RETENTION_DAYS` (minimal 7). Dibersihkan otomatis tiap hari, bersama job lama (30 hari) dan notifikasi terbaca (90 hari).
- Versi OS dan database tiap VM: **dideteksi panel dari VM**, tidak diasumsikan. Database dipasang dari panel (menu Aplikasi).

## Checklist produksi (urutan)

1. **VM panel** (Debian/Ubuntu, terpisah dari VM client): pasang Node.js LTS (>= 22), `build-essential` dan `python3` (untuk modul native `better-sqlite3`/`argon2` bila tidak ada binari siap pakai).
2. **User non-root**: `useradd --system --home /opt/panelvm --shell /usr/sbin/nologin panelvm`.
3. **Kode dan build** (sebagai root atau user deploy, kepemilikan file ke root agar service tidak bisa mengubah kodenya):
   ```
   git clone <repo> /opt/panelvm && cd /opt/panelvm
   npm ci && npm run build
   ```
4. **Konfigurasi**: `install -d -m 0750 -o root -g panelvm /etc/panelvm`, salin `.env.example` ke `/etc/panelvm/panel.env`, isi nilainya, lalu `chmod 0640` dan `chown root:panelvm`. Buat kunci: `openssl rand -base64 32` (master key) dan `openssl rand -base64 48` (session secret). **Jangan commit** file ini.
5. **Data**: `install -d -m 0700 -o panelvm -g panelvm /var/lib/panel` (DB `panel.db` dibuat berizin 0600).
6. **Migrasi dan admin pertama** (skrip hasil build dijalankan sebagai `panelvm`; env dibaca langsung dari file dengan `--env-file`, teruji):
   ```
   cd /opt/panelvm/apps/server
   sudo -u panelvm node --env-file=/etc/panelvm/panel.env dist/scripts/migrate.js
   sudo -u panelvm node --env-file=/etc/panelvm/panel.env dist/scripts/create-admin.js   # interaktif
   ```
   Admin mengaktifkan 2FA saat login pertama. (`npm run db:migrate`/`create-admin` untuk pengembangan memakai `.env` di root repo.)
7. **systemd**: salin `deploy/panelvm.service`, `deploy/panelvm-backup.service`, `deploy/panelvm-backup.timer` ke `/etc/systemd/system/`, lalu `systemctl daemon-reload && systemctl enable --now panelvm panelvm-backup.timer`. Cek hardening dengan `systemd-analyze security panelvm.service`. Jika panel crash terus saat start, lihat `journalctl -u panelvm -n 50` (restart otomatis tiap 3 detik membuatnya tampak "running" padahal tidak mendengarkan di port). Catatan: unit wajib mengizinkan `AF_NETLINK` di `RestrictAddressFamilies`, kalau tidak Node gagal dengan "Unknown system error 97". **[belum diuji di systemd nyata]** (sintaks terverifikasi dengan `systemd-analyze verify`).
8. **NPM**: lihat bagian berikut.
9. **Firewall**: lihat bagian berikut.
10. **Uji penerimaan**: login dengan 2FA, buat VM + setujui host key, buka terminal, uji isolasi (client A tidak bisa membuka VM B), suspend akun, dan uji dari **dalam VM client** bahwa VM panel/Proxmox tidak terjangkau.

## Uji lewat IP lokal tanpa HTTPS (sementara)

Sebelum domain dan NPM siap, panel bisa dites lewat `http://<IP-VM-panel>:3000` di jaringan lokal:

```
APP_ORIGIN=http://192.168.1.50:3000     # persis alamat yang diketik di browser (IP dan port)
INSECURE_HTTP=true
TRUST_PROXY=false
```

`INSECURE_HTTP` membuat cookie sesi tanpa `Secure`/`__Host-` (browser menolak cookie aman di HTTP biasa). Konsekuensinya password, kode 2FA, dan sesi berjalan sebagai **teks biasa** di jaringan. Pakai hanya di LAN tepercaya, **jangan** buka port 3000 ke internet, dan hapus `INSECURE_HTTP` begitu pindah ke domain + HTTPS (ganti `APP_ORIGIN` ke `https://...`). Panel menolak start bila `INSECURE_HTTP=true` tetapi `APP_ORIGIN` berawalan `https://`. Teruji di level test; belum dicoba dari browser di jaringan Anda.

## Nginx Proxy Manager

- Proxy host `vm.thegt.my.id` ke `http://<IP VM panel>:3000`. Aktifkan **Websockets Support** (terminal), SSL Let's Encrypt, dan **Force SSL**. Antarmuka admin NPM (port 81) jangan terbuka ke internet.
- **`TRUST_PROXY`**: isi dengan **IP NPM** (atau beberapa IP/CIDR dipisah koma), mis. `TRUST_PROXY=192.168.1.10`. Dengan begitu header `X-Forwarded-For` hanya dipercaya dari NPM dan tidak bisa dipalsukan oleh pihak lain (ada test yang membuktikan). `TRUST_PROXY=true` mempercayai semua hop dan hanya aman bila port panel **tidak** bisa dijangkau selain lewat NPM; `false` berarti IP klien yang tercatat adalah IP NPM (rate limit akan berlaku untuk semua pengguna sekaligus).
- HSTS diatur di NPM (aktifkan setelah HTTPS stabil); aplikasi tidak mengirim HSTS.
- Panel menyajikan SPA dan API dari origin yang sama (tanpa CORS). Cookie sesi `__Host-sid` mewajibkan HTTPS.

## Firewall dan isolasi jaringan **[belum diuji di jaringan Anda]**

- **VM panel**: hanya menerima dari NPM (port 3000) dan SSH dari jaringan admin; hanya keluar ke port SSH VM target (+ DNS). Contoh `deploy/nftables.panel-vm.conf.example` (sintaks lolos `nft -c`; terapkan dari konsol Proxmox, bukan dari SSH).
- **VM client**: tidak boleh menjangkau VM panel, port 8006 Proxmox, maupun SSH host Proxmox. Terapkan dengan Proxmox Firewall (aturan per VM/IPSet) atau di MikroTik, lalu **uji dari dalam VM client** (`nc -zv <ip-panel> 3000`, `nc -zv <ip-proxmox> 8006`, `nc -zv <ip-proxmox> 22` harus gagal).
- MikroTik/L2TP: yang diteruskan ke luar hanya port 443 menuju NPM.
- Akses darurat ke VM tetap lewat konsol Proxmox bila kunci SSH panel terhapus oleh client.

## Menambah VM

1. Admin: Kelola VM, Tambah VM. Panel membuat kunci SSH ed25519 khusus VM itu (private key tidak pernah keluar dari server panel).
2. Pasang public key yang tampil ke `~/.ssh/authorized_keys` user SSH di VM (disarankan `root` agar semua fitur bekerja; user lain butuh `sudo -n` tanpa password).
3. Pindai host key, cocokkan fingerprint dengan `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` di VM, lalu setujui. Bila fingerprint berubah kelak, koneksi ditolak sampai admin menyetujui ulang.
4. Tes koneksi, lalu hubungkan ke client. Panel memeriksa status VM tiap `VM_CHECK_INTERVAL_SEC` detik (60 bawaan, 0 = mati) dan memberi notifikasi saat online/offline berubah.

## Fitur per modul: catatan operasional

### Aplikasi (installer)

- OS yang didukung: **Debian dan Ubuntu** (dibaca dari `/etc/os-release`). Katalog tetap: alat dasar, Nginx, PHP-FPM (banyak versi, ekstensi umum Laravel + opsional), Composer (installer resmi + verifikasi checksum SHA-384), MariaDB, MySQL, PostgreSQL, Redis. Versi mengikuti repositori OS di VM (Ubuntu 24.04: PHP 8.3, MariaDB 10.11, PostgreSQL 16 pada uji kami).
- **Repositori PHP tambahan (Ondřej Surý)** untuk banyak versi PHP: opsional dengan persetujuan eksplisit di UI. Ubuntu memakai PPA `ppa:ondrej/php`; Debian memakai paket keyring `debsuryorg-archive-keyring`. **[belum diuji di Debian/Ubuntu nyata]**; langkah Debian disusun dari sumber sekunder (situs resmi diblokir dari lingkungan pengembangan). Gagal dengan pesan jelas bila ada yang tidak cocok.
- Repositori vendor database (dev.mysql.com, mariadb.org, PGDG) belum ada; menambahnya butuh keputusan Anda. MySQL dan MariaDB tidak bisa dipasang bersamaan. Satu proses instalasi per VM pada satu waktu.

### Database manager

- **MySQL/MariaDB**: klien `mariadb`/`mysql` dijalankan sebagai user SSH lewat unix socket, SQL lewat stdin. Teruji pada **MariaDB 10.11 di Ubuntu 24.04**. **[belum diuji]** pada MySQL Oracle, MariaDB versi lain, dan Debian. Bila root database memakai password, panel menampilkan "root DB butuh password" dan tidak mengelola database itu sampai root memakai `unix_socket`/`auth_socket`. User dibuat untuk host `localhost` dan `127.0.0.1`.
- **PostgreSQL**: perintah dijalankan sebagai user sistem `postgres` lewat `runuser` + `psql` (peer auth). Teruji pada **PostgreSQL 16 di Ubuntu 24.04**; **[belum diuji]** pada versi lain (terutama perilaku schema `public` pada PG <= 14). Model akses: "Penuh" = pemilik database; "Baca saja" = CONNECT + SELECT pada tabel yang ada saat ini (tabel baru perlu "Beri akses" ulang). Nama user berawalan `pg_` ditolak (dicadangkan PostgreSQL). Aplikasi di VM yang sama memakai `DB_HOST=127.0.0.1` dan butuh `scram-sha-256`/`md5` untuk `127.0.0.1` di `pg_hba.conf` (bawaan Debian/Ubuntu sudah benar).
- Password database dibuat panel (24 karakter), ditampilkan **sekali**, tidak disimpan di DB panel, audit, notifikasi, atau job.

### Situs web dan deploy kode

- Jenis: **Laravel** (document root `public/`), **PHP** biasa/framework lain, **statis**. Struktur di VM: `/var/www/<domain>`, `/etc/nginx/sites-available/<domain>.conf` (+ symlink ke `sites-enabled`), PHP-FPM lewat `/run/php/php<versi>-fpm.sock`. Konfigurasi diuji `nginx -t` dengan rollback otomatis.
- Nginx di VM mendengarkan **port 80**; arahkan domain di NPM ke `IP-VM:80` (SSL diurus NPM). Nginx memilih situs menurut header Host.
- Deploy dari **arsip** (.zip/.tar.gz/.tgz/.tar, unggah streaming) atau **Git publik** (https tanpa kredensial; repositori privat: unggah arsip). Preset Laravel: folder tulis, `.env` dari `.env.example`, `composer install --no-dev`, `APP_KEY`, `storage:link`, migrasi/optimize (opsional), pemilik `www-data`, reload PHP-FPM. Update tidak menimpa `.env` dan `storage/app`/`storage/logs`. Teruji dengan proyek Laravel **tiruan** (artisan + composer.json tanpa dependensi); **[belum diuji]** dengan Laravel asli yang menarik dependensi dari Packagist.
- **Web server: Nginx atau Apache, salah satu per VM.** Keduanya saling konflik di menu Aplikasi (yang satu tidak bisa dipasang bila yang lain sudah ada), seperti MySQL dan MariaDB. Situs memakai yang terpasang; bila keduanya ada (dipasang di luar panel), pembuatan situs meminta pilihan. Apache memakai VirtualHost di `/etc/apache2/sites-available/<domain>.conf`, PHP lewat PHP-FPM (`proxy_fcgi`), `.htaccess` diizinkan, modul `rewrite proxy proxy_fcgi setenvif headers` diaktifkan otomatis, dan konfigurasi diuji `apache2ctl configtest` dengan rollback. Sintaks VirtualHost diperiksa dengan `httpd -t` Apache 2.4 sungguhan; **[belum diuji]** di Apache Debian/Ubuntu nyata (soket PHP-FPM, `a2enmod`).
- **Folder dokumen** dapat dipilih per situs (tombol *Folder dokumen*): panel mendaftar subfolder (maks. 3 tingkat, melewati `vendor`, `node_modules`, `storage`, `.git`) dan menandai yang berisi `index.php`/`index.html`. Setelah deploy, bila folder bawaan (Laravel: `public`) tidak berisi index, panel memilih otomatis folder yang berisi index (satu kandidat, atau nama umum seperti `public_html`, `dist`); bila ambigu, pengguna diberi tahu di log untuk memilih sendiri.
- **Deploy dari URL** (tab *Dari URL / Google Drive*): VM mengunduh arsip langsung dari sumbernya, tidak lewat panel dan Cloudflare, sehingga cepat untuk file besar. Hanya `https`; link file Google Drive dan Dropbox dinormalkan, link folder Drive dan Google Docs ditolak dengan petunjuk. Jenis arsip (zip/gzip/tar) dideteksi dari isi berkas; bila yang kembali halaman web (mis. akses Drive belum "Siapa saja yang memiliki link"), job gagal dengan pesan jelas. Batas ukuran `MAX_URL_DEPLOY_MB` (bawaan 2048). Audit hanya mencatat host. **[belum diuji]** terhadap Google Drive sungguhan (perilaku halaman peringatan file besar bisa berubah); skrip unduh diuji dengan `curl` tiruan.
- **Migrasi Laravel yang menunggu `.env`**: sebelum `artisan migrate`, deploy memeriksa koneksi database dari `.env` (skrip PHP statis, tidak pernah mencetak password). Bila belum bisa, job berhenti berstatus *Menunggu Anda* dengan petunjuk; setelah `.env` diperbaiki, tekan **Lanjutkan** (diperiksa ulang) atau **Batalkan**. Menunggu lebih dari 30 menit atau server panel restart membatalkan job. Panduan langkah demi langkah ada di halaman Situs Web.
- **"Welcome to nginx" setelah deploy** bukan berarti deploy gagal: halaman itu milik server bawaan Debian (`listen 80 default_server`), yang melayani setiap permintaan yang header Host-nya tidak cocok dengan domain situs mana pun, misalnya dibuka lewat IP VM, lewat domain lain, atau lewat Preview Web tanpa kolom *Host situs*. Situs panel hanya cocok bila Host = domain-nya. Cara memperbaiki: buka lewat domain situs (atau isi *Host situs* di preview), atau pakai tombol **Jadikan situs utama** (khusus Nginx): panel melepas symlink `/etc/nginx/sites-enabled/default` (berkas `sites-available/default` tidak dihapus) dan menulis ulang konfigurasi situs dengan `listen 80 default_server`; diuji `nginx -t` dengan rollback otomatis (halaman bawaan dipulihkan bila ditolak). Hanya satu situs utama per VM; melepasnya memulihkan halaman bawaan. Untuk Apache belum ada tombolnya: jalankan `sudo a2dissite 000-default && sudo systemctl reload apache2` di terminal.
- **Siapkan Laravel** (menu situs Laravel): daftar langkah dalam urutan baku `.env` > `composer install` > `key:generate` > database > `migrate` > `db:seed` (opsional) > `storage:link` > `optimize`, dengan status terdeteksi lewat skrip baca-saja statis (`GET .../laravel/status`). Tombol menjalankan langkah yang belum selesai sebagai satu job (`POST .../laravel/setup`); urutan SELALU dijaga server walau pilihan diacak, ditutup dengan pemilik file, izin tulis, dan reload PHP-FPM. Database tidak dijalankan otomatis: tombol *Siapkan database* membuka dialog yang mengisi `.env`. Migrasi tetap menunggu bila `.env` database belum benar. **[belum diuji dengan Laravel asli]**
- Node.js/Python ada di bagian *Website (tab PHP, Node.js, Python)* di bawah.

### Monitoring dan Service

- Monitoring: satu skrip statis baca-saja (`/proc`, `df`, `ps`); CPU diukur dari dua sampel `/proc/stat` selang 1 detik; UI memperbarui tiap 5 detik.
- Service manager (systemd): `list-units`, `start/stop/restart/reload/enable/disable`, dan `journalctl` (maks. 500 baris). Layanan sistem (`ssh`, `sshd`, `dbus`, `systemd-*`, `networking`, `NetworkManager`) dilindungi: hanya `reload`. **[belum diuji di systemd nyata]**: sandbox pengembangan tidak memakai systemd, jadi integrasi diuji dengan `systemctl`/`journalctl` **palsu** di VM nyata, dan parser diuji dengan format keluaran sesuai dokumentasi systemd. Verifikasi di satu VM nyata sebelum diandalkan.

### Preview web (alamat sementara ke aplikasi di VM)

Client dapat menampilkan aplikasi yang sedang dikembangkan di VM-nya lewat alamat `https://pv-<acak>.<PREVIEW_BASE_DOMAIN>`, tanpa mengatur IP/port/NPM/Cloudflare per VM. Panel meneruskan trafik HTTP dan WebSocket ke `127.0.0.1:<port>` **di dalam VM** lewat koneksi SSH yang sudah ada (port-forward, seperti `ssh -L`). Tidak ada port tambahan di VM dan tidak ada perubahan firewall: VM panel tetap hanya keluar ke port SSH VM.

- **Siapa:** hanya client pemilik VM yang bisa membuat preview. Admin memantau semua preview aktif (menu *Preview Live*, lengkap dengan status live dan jumlah koneksi) dan bisa mencabutnya.
- **Alamat:** `https://pv-<alias>.<PREVIEW_BASE_DOMAIN>`. Alias dipilih client (3-30 huruf kecil/angka/tanda hubung, unik; kata yang menyesatkan seperti `login` atau `admin` ditolak) atau dikosongkan untuk alamat acak 130 bit yang tidak bisa ditebak. Alias tidak bisa diganti setelah dibuat (cabut lalu buat baru).
- **Akses (dipilih client per preview):** *publik* (siapa pun yang tahu alamatnya) atau *dengan kata sandi* (minimal 8 karakter, disimpan sebagai hash argon2id). Pengunjung memasukkan kata sandi di halaman panel di host preview, lalu mendapat cookie 12 jam (`HttpOnly`, terikat ke satu preview) yang mati seketika bila kata sandi/mode diubah. Tebakan kata sandi dibatasi 8 per IP dan 60 total per 10 menit; IP yang terus membuka alias tak dikenal diperlambat (40 per menit). Path `/__pv/login` di host preview dipakai panel dan tidak diteruskan ke aplikasi. **Alias dengan akses publik mudah ditebak**: pakai kata sandi bila isinya bukan untuk umum.
- **Masa berlaku dan pencabutan:** 1 jam sampai 7 hari (bawaan 24 jam), bisa diperpanjang dan dicabut. Maksimal 3 preview aktif per VM. Preview terhapus otomatis saat dicabut, kedaluwarsa, akun pemilik disuspend, VM dilepas/dihapus, atau modul `previews` dimatikan; koneksi yang sedang terbuka ikut diputus.
- **Keamanan:** preview berjalan di origin terpisah dari panel, jadi script aplikasi pengguna tidak bisa memakai sesi panel. Request di host preview tidak pernah mencapai rute panel (termasuk `/api`). Alamat preview tidak dicatat di audit log.

**Menyalakan fitur**

1. Isi `PREVIEW_BASE_DOMAIN=thegt.my.id` di `/etc/panelvm/panel.env`, lalu `sudo systemctl restart panelvm`. Kosong = fitur mati.
2. Arahkan **semua** `*.thegt.my.id` ke panel. Karena IP publik dari penyedia mengganti IP sumber paket, jalur yang disarankan adalah **Cloudflare Tunnel**: di Zero Trust > Networks > Tunnels > tunnel Anda > *Published application routes*, tambahkan hostname `*.thegt.my.id` dengan layanan `http://<IP VM panel>:3000`. Bila DNS wildcard tidak dibuat otomatis, tambahkan CNAME `*` ke `<id-tunnel>.cfargotunnel.com` (proxied). Sertifikat Universal SSL Cloudflare mencakup `*.thegt.my.id` (satu tingkat); sertifikat wildcard di NPM tidak diperlukan pada jalur ini.
3. `TRUST_PROXY` harus berisi IP host `cloudflared` (mis. `192.168.10.150`) agar IP pengunjung yang tercatat benar. Tutup port 80/443 publik di MikroTik sehingga tunnel menjadi satu-satunya pintu masuk.
4. Alternatif lewat NPM (tidak disarankan selama IP sumber diganti penyedia): proxy host `*.thegt.my.id` ke panel dengan sertifikat wildcard (DNS challenge) dan **Websockets Support** aktif.

**Catatan operasional**

- `sshd` di VM harus mengizinkan `AllowTcpForwarding yes` (bawaan Debian/Ubuntu). Bila dilarang, halaman preview dan tombol *Cek port* menjelaskannya.
- **Port:** 80 atau 1024-65535 (selain port SSH VM). Port sistem lain (22, 25, 443, dst.) ditolak. Untuk situs Nginx di port 80, isi kolom *Host situs* (mis. `blog.contoh.com`) agar Nginx memilih situs yang benar; tanpa itu Nginx menampilkan situs default. Aplikasi yang membuat URL absolut dari domain aslinya (mis. `APP_URL` Laravel) akan mengarahkan pengunjung ke domain itu, bukan ke alamat preview.
- Header `Host` ke aplikasi ditulis ulang menjadi `localhost:<port>`; `X-Forwarded-For/Host/Proto` diisi panel. Respons diberi `X-Robots-Tag: noindex` dan `Cache-Control: no-cache` bila aplikasi tidak menentukannya.
- Paket gratis Cloudflare membatasi body request 100 MB; ini berlaku untuk upload lewat preview, bukan untuk file manager panel bila jalurnya sama (periksa batasnya di jalur Anda).
- **[belum diuji]** di lingkungan nyata: Cloudflare Tunnel dengan hostname wildcard, HMR Vite lewat Cloudflare, dan sshd asli (diuji dengan server SSH tiruan yang meniru kode penolakan sshd). Verifikasi dengan satu aplikasi nyata sebelum dibagikan ke orang lain.

## Backup, restore, dan rotasi kunci

- **Backup DB**: timer `panelvm-backup.timer` atau manual `sudo -u panelvm node --env-file=/etc/panelvm/panel.env dist/scripts/backup-db.js` membuat salinan konsisten (API backup SQLite, aman saat panel berjalan), berizin 0600, menyisakan `BACKUP_KEEP` (14) terbaru di `BACKUP_DIR` (bawaan `<folder DB>/backups`). Cadangan **tidak** berisi master key.
- **Simpan `SECRETS_MASTER_KEY` terpisah dari backup DB** (mis. password manager). Tanpa kunci ini, kunci SSH tiap VM dan secret 2FA tidak bisa dibuka dan harus dibuat ulang.
- **Restore**: hentikan panel, salin berkas cadangan ke `DATABASE_PATH` (izin 0600, pemilik `panelvm`), pastikan `SECRETS_MASTER_KEY` sama dengan saat backup dibuat, jalankan panel. Uji restore secara berkala. Tambahkan juga snapshot Proxmox untuk VM panel.
- **Rotasi master key** (teruji, atomik). Hentikan panel (`systemctl stop panelvm`), lalu:
  ```
  cd /opt/panelvm/apps/server
  export NEW_SECRETS_MASTER_KEY="$(openssl rand -base64 32)"
  sudo --preserve-env=NEW_SECRETS_MASTER_KEY -u panelvm node --env-file=/etc/panelvm/panel.env dist/scripts/rotate-key.js
  echo "$NEW_SECRETS_MASTER_KEY"      # salin ke SECRETS_MASTER_KEY di /etc/panelvm/panel.env
  unset NEW_SECRETS_MASTER_KEY
  systemctl start panelvm
  ```
  Skrip membuat backup `*.pre-rotate-*.bak`, mengenkripsi ulang semua kunci SSH VM dan secret 2FA dalam satu transaksi (gagal = tidak ada yang berubah), dan membuang semua sesi. Kunci baru wajib berbeda dari yang lama (dibandingkan sebagai byte). Semua pengguna harus login ulang. Recovery code tidak terpengaruh (argon2). Simpan kunci baru di tempat aman, lalu hapus file `.bak` setelah memastikan panel berjalan dengan kunci baru. Kunci dibaca dari environment, bukan argumen, agar tidak terlihat di daftar proses.

## Menjalankan test

```
npm run lint && npm run typecheck && npm test        # unit + integrasi
npm run e2e                                          # E2E Playwright (butuh Chromium)
```

- **Integrasi VM nyata** (file, database, installer, situs, monitoring, service): jalankan `sudo apps/server/test/integration/setup-test-vm.sh /tmp/panel-test-vm` pada mesin sekali pakai (memasang sshd, MariaDB, Nginx, PHP-FPM lewat apt), lalu `PANEL_TEST_SSH_PORT=2222 PANEL_TEST_AUTHORIZED_KEYS=/tmp/panel-test-vm/authorized_keys npm test`. Tanpa variabel itu, suite integrasi dilewati otomatis. Untuk PostgreSQL pasang juga paket `postgresql` dan jalankan cluster-nya.
- **E2E**: `PLAYWRIGHT_CHROMIUM_PATH=/path/ke/chromium npm run e2e` (opsional; bila kosong Playwright memakai browsernya sendiri). Spesifikasi auth dan isolasi memakai server SSH palsu; spesifikasi `real-vm` ikut jalan bila variabel `PANEL_TEST_*` di atas diset.
- Test negatif lintas akun (IDOR) untuk semua endpoint modul selalu jalan tanpa VM nyata.

## Fitur tambahan: deploy, jadwal, aplikasi, phpMyAdmin

Semua fitur di bagian ini diuji dengan SSH dan Proxmox **tiruan**; **[belum diuji di VM nyata]**. Uji satu per satu di VM percobaan sebelum diandalkan.

- **Siapkan database untuk situs** (Situs Web): membuat database + user khusus (password acak, tampil sekali) dan mengisi `DB_*` di `.env` (Laravel; situs PHP biasa hanya bila `.env` sudah ada). Nama dibuat dari domain, bisa diubah.
- **Peringatan SQL berbahaya**: file `.sql` dipindai di browser sebelum diunggah. Bila berisi `DROP DATABASE/TABLE`, `TRUNCATE`, `CREATE DATABASE`, atau `USE`, pengguna harus mengetik nama database. Server juga mencatat jenis perintah itu di audit log dan memberi tahu admin untuk perintah yang menghapus data.
- **Jadwal & Worker**: cron di `/etc/cron.d/panelvm-<nama>` dan worker (mis. `queue:work`) sebagai unit systemd `panelvm-worker-<nama>.service`, semuanya sebagai `www-data`. Perintah dibatasi karakter aman (tanpa tanda kutip, `$`, `;`, `|`, `&`, `<`, `>`); untuk perintah rumit, buat skrip lalu panggil skripnya. Butuh paket `cron` (menu Aplikasi) untuk cron.
- **App Node/Python**: service systemd `panelvm-app-<nama>.service` + Nginx sebagai reverse proxy ke `127.0.0.1:<port>` (3001-3999, otomatis). Variabel `PORT` disediakan; variabel lain lewat `/var/www/<domain>/.env`. Hanya Nginx (Apache belum didukung). Butuh Node.js atau Python dari menu Aplikasi (versi mengikuti repositori OS).
- **phpMyAdmin**: dipasang di `/opt/phpmyadmin` (unduhan resmi + verifikasi SHA-256), dilayani Nginx **hanya di 127.0.0.1:8091 VM**, dibuka lewat tombol di halaman Database (tiket sekali pakai 60 detik, cookie akses 12 jam di host preview). Login memakai user database biasa; `root` dan password kosong dilarang. Syarat: Nginx, PHP-FPM, curl, `PREVIEW_BASE_DOMAIN`, dan modul Preview Web aktif untuk VM. URL unduhan memakai alamat "latest" resmi phpMyAdmin dan struktur folder rilis dideteksi otomatis; **periksa hasil pemasangan pertama dengan teliti**.
- **Mode Maintenance** (admin, menu Maintenance): non-admin melihat layar pemeliharaan dan API menjawab 503; admin tetap bekerja. Tersimpan di database sehingga bertahan saat panel di-restart. Saat panel benar-benar mati (restart), Nginx Proxy Manager menjawab 502; untuk halaman cantik pada kondisi itu, atur `error_page 502 503 504` di NPM (belum disiapkan di repo).
- **File Manager (unggah dan bentrok nama)**: unggahan memakai panel melayang di pojok kanan bawah dengan bar satu warna, kecepatan, sisa waktu, total, dan tombol batal per file. Batas ukuran satu file diatur `MAX_FILE_UPLOAD_MB` (bawaan **10240** = 10 GB; terpisah dari `MAX_UPLOAD_MB` yang tetap membatasi impor SQL dan arsip deploy). File di-stream ke VM lewat SFTP (tidak ditampung di memori panel) ke berkas sementara lalu di-rename. **Paket gratis Cloudflare membatasi body request 100 MB bila domain panel memakai awan oranye**; untuk file lebih besar gunakan awan abu-abu (DNS only) atau menu Unggah > Dari URL. Bila nama file sudah ada di folder tujuan, muncul dialog Lewati / Timpa / Simpan keduanya (per file atau semua sekaligus; folder tidak bisa ditimpa). Tempel (salin/potong) memakai pilihan yang sama lewat parameter `conflict` (`auto`, `rename`, `skip`, `replace`). Unggahan yang sedang berjalan terputus bila halaman ditutup (belum ada lanjut-unggah).
- **File Manager**: klik file teks langsung membuka editor (Ctrl+S simpan, peringatan bila ada perubahan belum disimpan); gambar dipratinjau; arsip membuka dialog Ekstrak (ke folder baru, folder ini, atau folder lain; bawaan tidak menimpa file yang ada); biner atau file lebih dari 1 MB ditawari unduh. Ada menu "Baru" (file/folder), "Unggah" (dari komputer, seret-dan-lepas, atau dari URL/Google Drive yang diunduh langsung oleh VM), salin/potong/tempel (Ctrl+C/X/V, nama bentrok menjadi "(salinan)"), hapus banyak item, klik kanan, pencarian di folder, pengaturan tampilan (file tersembunyi, urutan), dan **Log aktivitas file** dari audit log (siapa, kapan, apa; isi file tidak dicatat). Ekstrak zip butuh paket `unzip`, arsip zip butuh `zip` (menu Aplikasi, Alat dasar); pesan galat menyebut ini bila belum terpasang. Folder tidak bisa diunggah langsung dari browser (kompres dulu).
- **Tempat Sampah (File Manager)**: tombol Hapus bawaannya **memindahkan** item ke `/var/lib/panelvm-trash/<id>/` **di VM yang sama** (`data` = isi asli, `meta.json` = asal, jenis, ukuran, waktu; folder 0700 milik root), jadi tiap mesin punya sampahnya sendiri dan tidak ada tabel di database panel. Tombol "Sampah" di toolbar membuka daftar: Pulihkan (ke folder asal; folder yang hilang dibuat lagi; bila nama sudah dipakai, panel bertanya dulu lalu memulihkan dengan nama "nama (dipulihkan).ext", tidak pernah menimpa), Hapus selamanya, dan Kosongkan sampah. Hapus permanen tetap ada lewat centang "Hapus permanen" (tetap perlu mengetik konfirmasi). Item yang dihapus dari dalam folder sampah itu langsung permanen. Semua lewat SSH exec dengan argumen tetap (`stat`, `mv`, `tee`, `find`, `rm -rf` hanya pada folder sampah dengan id yang divalidasi regex); meta ditulis lewat stdin. Folder `/var/lib` dan sampah itu sendiri dilindungi dari penghapusan lewat panel. **Batasan yang perlu diketahui**: (1) selama item masih di sampah, **ruang disk belum lega**; kosongkan sampah atau tunggu masa simpan; (2) item dihapus otomatis setelah `TRASH_RETENTION_DAYS` (bawaan **30** hari, 1-365; dasarnya waktu ubah folder item) setiap kali ada penghapusan atau sampah dibuka; (3) bila item berada di disk/mount **lain** daripada `/var/lib`, memindah berarti menyalin, sehingga dibatasi `TRASH_MAX_CROSS_DEVICE_MB` (bawaan **1024** MB) dan harus menyisakan 512 MB ruang kosong; yang lebih besar ditolak dengan saran Hapus permanen; (4) hanya penghapusan lewat File Manager yang masuk sampah (bukan `rm` di terminal, dan bukan hapus situs/proyek/tugas dari menu lain). Audit: `files.trash`, `files.trash-restore`, `files.trash-purge` (juga otomatis), `files.trash-empty`; hanya path dan jenis, tanpa isi file. **[belum diuji di VM nyata]**: periksa terutama `mv` lintas disk, `df --output` (GNU coreutils), dan `find -mmin` di Debian/Ubuntu yang dipakai.
- **Monitoring dan Ringkasan VM**: panel mengambil metrik tiap menit lewat satu perintah SSH baca-saja per VM (CPU, memori, swap, beban, jaringan, disk I/O, disk root), menyimpannya di SQLite, dan menghapus yang lebih tua dari `METRICS_RETENTION_DAYS` (bawaan **5 hari**, maks. 30) tiap jam. `METRICS_INTERVAL_SEC=0` mematikan pengumpulan. Halaman Monitoring punya rentang Realtime/1 jam/6 jam/24 jam/5 hari, grafik SVG ringan (tanpa pustaka tambahan), dan tabel proses teratas (CPU dan memori), disk, antarmuka jaringan, serta port yang mendengarkan. Halaman Ringkasan (klik VM) menampilkan gauge, peringatan, situs, aplikasi, kunjungan 24 jam, dan perangkat lunak terpasang. Perkiraan ukuran: sekitar 7.200 baris per VM untuk 5 hari.
- **Statistik Web**: tiap `SITE_STATS_INTERVAL_SEC` (bawaan 300 detik, 0 = mati) panel membaca baris BARU access log semua domain satu VM (`/var/log/nginx/<domain>.access.log` atau `/var/log/apache2/...`) dengan satu perintah SSH, lalu menghitung tampilan halaman (GET bukan bot, bukan berkas statis, status 2xx/304), total permintaan, bot, kode status, bandwidth, pengunjung unik per jam, serta halaman/perujuk/IP teratas. Hanya agregat per jam yang disimpan (isi log tidak). Pengunjung unik dihitung per jam lalu dijumlahkan, jadi bersifat perkiraan. Konfigurasi Nginx baru (situs dan aplikasi) memakai `set_real_ip_from` jaringan privat + `X-Forwarded-For` agar IP pengunjung asli tercatat di belakang NPM/Cloudflare; situs lama diperbarui otomatis (sekali per situs) saat halaman Statistik Web mendeteksi log yang hanya berisi IP lokal, dan tombol "Perbarui konfigurasi situs" tersedia bila perlu diulang. Apache memakai mod_remoteip dengan pengaturan yang sama. Halaman Statistik Web juga menampilkan log akses/error/laravel.log dengan penyaring. **[belum diuji di VM nyata]**
- **Akses Remote (Tailscale)**: menu Aplikasi punya item Tailscale (dipasang dari repositori resmi `pkgs.tailscale.com` sesuai distro dan codename), dan halaman **Akses Remote** menyambungkannya: panel menjalankan `tailscale up --hostname=... --accept-dns=false --accept-routes=false` dengan batas waktu, lalu menampilkan tautan login sekali pakai. **VM bergabung ke jaringan Tailscale milik akun yang login** (idealnya akun pemilik VM sendiri), bukan ke jaringan admin, jadi tidak membuka jalan ke server lain; token/auth key tidak pernah lewat panel. Setelah login, pengguna memasang Tailscale di perangkatnya dan memakai `ssh <user>@<IP Tailscale>`. Untuk CT, perangkat `/dev/net/tun` harus diaktifkan dari Proxmox. Bila nanti VM dimasukkan ke tailnet milik admin, WAJIB atur ACL Tailscale (tag per VM, tolak VM ke perangkat lain) supaya VM tidak bisa menjangkau VM panel. **[belum diuji di VM nyata]**
- **Pengumuman**: admin menulis info pembaruan di menu Pengumuman (teks biasa; `## judul`, daftar `- `, `**tebal**`; HTML tidak diproses). Pengumuman aktif muncul sebagai jendela "Info pembaruan" saat pengguna login: maksimal 3 pengumuman terbaru sekaligus, dihitung sekali per sesi login, berhenti setelah batas "tampil maksimal" (1-20, bawaan 3) atau bila pengguna memilih "Jangan tampilkan lagi". "Tampilkan ulang ke semua pengguna" saat mengubah mengatur ulang hitungan. Panel tidak membuat pengumuman otomatis dari riwayat commit.
- **Website (tab PHP, Node.js, Python)**: menu **Website** menggabungkan Situs Web dan App Node/Python (alamat lama `/sites` dan `/apps` dialihkan). Tab PHP berisi Laravel, PHP biasa, dan situs statis. Tab Node.js dan Python punya form sendiri: sumber kode (folder di VM atau clone Git), tombol **Periksa folder** (membaca `package.json`/lockfile atau `requirements.txt` dan mengisi package manager, script, dan framework otomatis), domain **opsional** (tanpa domain, app hanya di `127.0.0.1:<port>`), folder proyek bebas di `/var/www` atau `/srv`, beberapa perintah setup berurutan (dependensi, build), virtualenv Python (`venv`, dibuat sebagai www-data) dengan Gunicorn atau Uvicorn, dan variabel lingkungan (isi langsung atau muat dari berkas; ditulis ke berkas ber-izin 600 di VM, tidak disimpan di database panel). **Preset framework** (kotak *Jenis aplikasi*, juga terdeteksi otomatis dari *Periksa folder*): **Express.js** (script start, aplikasi membaca `PORT`), **React** dan **Vue.js** (install, `build`, lalu folder hasil build `dist`/`build` disajikan statis dengan paket `serve` yang dipasang lokal `npm install --no-save serve` dan berjalan di `127.0.0.1:<port>`; sengaja tidak memakai `vite preview` karena menolak Host selain localhost), **Django** (Gunicorn pada `<paket>.wsgi:application` yang ditebak dari `<paket>/wsgi.py`, `manage.py migrate` otomatis, `collectstatic` opsional; isi `ALLOWED_HOSTS` dengan domain), **Flask** (Gunicorn `app:app`) dan **FastAPI** (Uvicorn `main:app`). Ringkasan perintah ditampilkan sebelum dijalankan. Proyek dijalankan sebagai www-data. Yarn dan pnpm harus sudah terpasang di VM. **[belum diuji di VM nyata]**
- **Batas situs per client** (Kelola Pengguna, kolom Situs web) dan **sesi login 24 jam** (idle dan absolut).
- **Sewa & Tagihan** (admin, menu Sewa & Tagihan) berlaku **per VM**, bukan per client: satu client dengan beberapa VM punya masa sewa berbeda untuk tiap VM. Admin menerapkan **paket** ke sebuah VM: bawaan **TRIAL** (7 hari, gratis), **1 BULAN**, **2 BULAN** (harga bisa diubah), paket buatan sendiri lewat *Kelola paket*, atau **Kustom** (bulan + hari). Penerapan paket memperpanjang dari akhir masa sewa saat ini (atau dari hari ini bila sudah habis) dan tercatat di riwayat dengan jumlah dibayar (pembayaran tunai/transfer di luar panel, tanpa pembayaran online). Entri terakhir bisa dibatalkan bila salah catat. Client melihat sewa tiap VM miliknya di menu **Langganan** (tanpa catatan internal admin); spanduk muncul saat sisa 7 hari atau kurang. Notifikasi dikirim ke pemilik VM dan admin sekali saat hampir habis dan sekali saat habis (sapuan tiap menit). **Saat sewa sebuah VM habis: client tidak bisa membuka terminal VM itu (403 `rental_expired`) dan sesi terminalnya yang sedang berjalan diputus dalam hitungan menit (maksimal ~1 menit lewat sapuan, ~15 detik lewat pengecekan sesi).** Admin tidak diblokir. Modul lain (file, database, dst.) tidak dikunci, dan akun tidak otomatis disuspend; admin yang memutuskan. VM tanpa data sewa tidak dibatasi. Migrasi 020 memindahkan data sewa per client lama: disalin ke tiap VM miliknya, riwayat pembayaran ke VM tertua (backup DB dulu).
- **Preview web mengikuti sewa VM**: tiap VM punya kebijakan preview yang diatur admin (*Atur*): *Ikut masa sewa* (preview VM itu berhenti saat sewa habis; admin dapat menambah **N bulan tambahan** setelahnya) atau *Permanen* (tidak terikat sewa). Preview baru dipotong sampai batas itu, dan bila batas lewat preview tidak bisa dibuat/diperpanjang (403 `rental_ended`) serta yang berjalan dihentikan oleh sapuan tiap menit. Preview yang diatur permanen per preview (menu Preview Live) dan preview sistem (phpMyAdmin) tidak ikut. VM tanpa data sewa tidak dibatasi.
- **Buat CT (LXC) dari panel**: tombol *Buat CT* di Admin > Proxmox membuat container Debian/Ubuntu dari template resmi Proxmox (diunduh otomatis bila perlu), menyalakannya, menunggu SSH, dan mendaftarkannya sebagai VM panel (login root, kunci SSH khusus panel). Tombol restart dan status daya memakai jalur `/lxc/`. Hak token tambahan dan batasan ada di `docs/PROXMOX.md`. Migrasi 021 menambah kolom `kind` di `vm_proxmox`. **[belum diuji di Proxmox nyata]**

## Yang masih harus diverifikasi di lingkungan nyata

Daftar jujur hal yang **belum** teruji di lingkungan pengembangan:

1. Jaringan: firewall Proxmox/MikroTik, isolasi VM client dari VM panel dan host Proxmox, NPM + HTTPS + WebSocket di belakang domain asli.
2. systemd nyata: unit `panelvm.service`/backup timer, service manager (hanya diuji dengan `systemctl` palsu).
3. Debian nyata dan versi lain: repositori PHP Sury, MySQL Oracle, MariaDB selain 10.11, PostgreSQL selain 16, perilaku autentikasi root database.
4. Laravel asli dengan dependensi Packagist.
5. Perilaku `TRUST_PROXY` dengan NPM Anda (uji dengan header palsu dari luar lalu pastikan IP di audit log benar).
6. Pen-test oleh pihak independen (belum ada).
7. Preview web: Cloudflare Tunnel dengan hostname wildcard, HMR Vite lewat Cloudflare, dan `sshd` asli dengan `AllowTcpForwarding` (lihat bagian Preview web).

## Cloudflare Tunnel untuk situs client

Menu **Cloudflare Tunnel** (per VM, hak modul Aplikasi) membantu client meng-online-kan situsnya lewat Cloudflare tanpa membuka port atau IP publik. Alurnya, yang juga tampil sebagai tahapan di halaman itu:

1. Domain client harus memakai DNS Cloudflare.
2. Panel memasang `cloudflared` dari repositori resmi (`pkg.cloudflare.com`, "any main") lewat menu Aplikasi atau tombol di halaman tunnel.
3. Client membuat tunnel di dashboard Cloudflare (Zero Trust, Networks, Tunnels, Cloudflared) dan menyalin **token** (berawalan `eyJ`).
4. Token ditempel di panel. Panel menulisnya ke `/etc/cloudflared/panel.env` (izin 600, hanya root) sebagai `TUNNEL_TOKEN`, memasang unit `cloudflared-panel.service` (`EnvironmentFile`, tanpa token di argumen proses), lalu menyalakannya. Token tidak pernah dikembalikan ke browser, tidak masuk log atau audit.
5. Di dashboard Cloudflare, tab Public Hostname: domain diarahkan ke `http://localhost:80` (Nginx di VM) atau `http://localhost:PORT` (aplikasi). Domain yang sama harus ada di menu Website.
6. Konfigurasi Nginx/Apache buatan panel mempercayai `X-Forwarded-For` dari `127.0.0.0/8` dan jaringan privat, jadi IP pengunjung asli tetap tercatat di belakang tunnel maupun NPM.

Jangan menjalankan `cloudflared service install` manual di VM yang sama; panel memakai layanan `cloudflared-panel` sendiri. "Matikan tunnel" menghentikan layanan dan menghapus token dari VM. **[belum diuji di VM nyata; perintah apt dan variabel TUNNEL_TOKEN mengikuti dokumentasi Cloudflare]**

## Salin ke AWS (server cadangan)

Tombol **Salin ke AWS** (menu Website, khusus admin) mengirim salinan sebuah situs (berkas, `.env`, database) ke server cadangan AWS sebelum server rumah dimatikan untuk perbaikan. Rancangan dan kontraknya ada di [RANCANGAN-SALIN-KE-AWS.md](RANCANGAN-SALIN-KE-AWS.md); skenario pemakaiannya di [SKENARIO-FAILOVER.md](SKENARIO-FAILOVER.md). **[belum diuji dengan penerima AWS dan CT nyata]**: seluruh alurnya diuji dengan penerima AWS dan CT tiruan (`test/awscopy.test.ts`); penerima aslinya sudah terpasang di AWS, tetapi belum dicoba bersama panel.

**Prasyarat**

1. VM panel dan server AWS ada di tailnet Tailscale yang sama (VM panel butuh Tailscale; CT **tidak**).
2. Penerima di AWS terpasang (`panel/terima.py` di proyek AWS). Public key panel ditempel di panel AWS > Pengaturan > Salin dari panel rumah; panel AWS memasangnya dengan `restrict,command="..."` agar hanya bisa menjalankan perintah kontrak (`status`, `mulai`, `kirim-berkas`, `kirim-env`, `kirim-db`, `terapkan`, `batal`).
3. Admin > **Server AWS**: isi IP Tailscale AWS, simpan (panel membuat kunci ed25519), pasang public key-nya di AWS, **pindai host key** dan cocokkan fingerprint (ED25519) dengan yang tertera di halaman Pengaturan panel AWS, setujui, lalu **Tes koneksi**.

**Cara kerja**

- Tombol ada di menu **Kelola** tiap situs (tab PHP) dan aplikasi Node.js. Dialog membaca situs di CT (hanya baca), menampilkan ukuran, peringatan, dan pilihan database (ikuti `.env`, pilih dari CT, siapkan di AWS tetapi isi data manual, atau tanpa database), lalu menjalankan job latar belakang: periksa AWS, baca situs, `mulai`, kirim berkas (tar.gz), `.env`, dump database (gzip), dan `terapkan`.
- Data dialirkan CT, panel, lalu AWS tanpa disimpan di disk panel. Kegagalan di CT (tar atau dump gagal di tengah) diperiksa setelah aliran selesai dan membatalkan job (`batal`); `terapkan` tidak pernah dipanggil bila ada langkah yang gagal. Satu job per VM, jadi dua klik beruntun tidak membuat dua salinan.
- Bila langkah database gagal, dialog menawarkan **Salin tanpa data database** dan **Unduh dump (.sql.gz)** (diimpor manual lewat menu Database di panel AWS).
- `terapkan` bisa sukses dengan HTTP 500 (salinan terpasang, aplikasinya error): ditampilkan sebagai peringatan "Terpasang, aplikasi error", bukan sukses penuh. Bila nama database bentrok atau user `root` diganti, penerima melaporkannya lewat peringatan yang ikut tampil di log job. `terapkan` diberi batas waktu 2 jam karena bisa lama (npm, import database).
- **Pemeriksaan situs aktif dilakukan per situs, bukan global.** Panel memanggil `status` lalu mencocokkan situs dengan `sites[]` lewat nama (domain `toko.contoh.com` menjadi `toko-contoh-com`); situs yang belum ada di AWS dianggap tidak aktif. Situs yang tidak aktif disalin seperti biasa walau situs lain sedang melayani pengunjung di AWS (`active_domains`). Panel tidak lagi memakai `mode` dan tidak menangani kode `MODE_AKTIF`.
- **Situs yang sedang aktif di AWS** (`sites[].active = true`): dialog menampilkan peringatan "Situs ini sedang melayani pengunjung di AWS. Menyalin menimpa data terbaru di AWS (database dan berkas)." dengan pilihan **Batal** atau **Timpa data di AWS**. Hanya pilihan timpa yang mengirim `"timpa": true` di manifest perintah `mulai`; di keadaan lain field itu tidak dikirim. Tanpa persetujuan timpa, panel berhenti sebelum membaca CT dan sebelum mengirim apa pun selain `status`, lalu menandai salinan terakhir "Ditunda: situs sedang aktif di AWS" (bukan gagal). Bila status AWS ternyata sudah berubah setelah dialog dibuka dan penerima menjawab `SITUS_AKTIF` pada `mulai`, panel menampilkan pesan yang sama (bukan kegagalan umum) dan job dihentikan tanpa `terapkan`; buka dialog lagi untuk memilih.
- **Timpa hanya untuk admin**, dicek di server (permintaan `overwrite` dari non-admin ditolak 403) dan tercatat di audit log: aksi `awscopy.overwrite` dengan hasil `ok` (ditimpa) atau `denied` (ditolak karena belum dikonfirmasi), memuat siapa, VM, situs, dan IP; juga kolom `overwrite` di aksi `awscopy.start`. Pengalihan DNS tidak dilakukan dari panel ini.

**Catatan implementasi (berbeda dari rancangan, sengaja)**

- Koneksi ke AWS memakai pustaka `ssh2` (bukan proses `ssh`), dengan host key yang disetujui admin dan diperiksa tiap koneksi. Perintah dikirim polos tanpa kutip sesuai kontrak.
- Dump database memakai driver database panel (klien/dump di CT sebagai root lewat socket), bukan kredensial dari `.env`: tidak ada password di argumen atau berkas sementara. Syaratnya database di CT bisa dikelola panel (lihat bagian Database manager). Bila tidak, pakai jalur manual. Kredensial `user/password` hanya dikirim bila admin mengisinya di dialog (untuk situs tanpa `.env`), tidak disimpan.
- Hanya MySQL/MariaDB. PostgreSQL dan aplikasi Python belum didukung kontrak penerima; dialog memberi peringatan.
- Kunci privat SSH AWS terenkripsi AES-256-GCM dan ikut `rotate-key`.


### Tarik dari AWS (kembali ke rumah)

Menu **Kelola** situs dan aplikasi Node punya **Tarik dari AWS...** (khusus admin). Dipakai setelah perbaikan rumah selesai, saat situs masih dialihkan ke AWS dan client menambah data di sana. Ini **bukan sinkron dua arah**: AWS adalah sumber kebenaran selama situs itu melayani pengunjung di sana, jadi database CT **ditimpa** dengan dump dari AWS dan berkas yang dipilih menimpa berkas bernama sama. Tidak ada penggabungan (merge). Kontrak perintah di sisi AWS ada di [PROMPT-AGENT-AWS-TARIK.md](PROMPT-AGENT-AWS-TARIK.md) (`tarik-info`, `tarik-mulai`, `tarik-db`, `tarik-berkas`, `tarik-selesai`, `tarik-batal`). **[belum diuji dengan penerima AWS dan CT nyata]**: tes memakai penerima dan CT tiruan, dan penerima asli perlu diperbarui lebih dulu (tanpa itu dialog menampilkan "penerima belum mendukung perintah tarik").

**Urutan yang disarankan**

1. Pastikan CT di rumah sudah sehat dan DNS situs **masih ke AWS**.
2. Buka dialog. Pratinjau menampilkan keadaan situs di AWS, jumlah baris per tabel (AWS dibanding CT, supaya terlihat seberapa banyak data yang masuk selama di AWS), dan jumlah berkas di folder yang dipilih. Bila CT punya baris **lebih banyak** daripada AWS di suatu tabel, dialog memperingatkan bahwa baris itu akan hilang.
3. Pilih database CT yang ditimpa, folder unggahan (bawaan `storage/app` untuk Laravel; hanya berkas yang berubah sejak salinan sukses terakhir), biarkan **Bekukan situs di AWS** tercentang, ketik domain situs, lalu tekan **Tarik dan timpa data di CT**.
4. Setelah job selesai, cek situs di CT, lalu alihkan DNS ke rumah lewat tombol **Kembalikan ke rumah** di panel AWS. Situs di AWS tetap dalam mode pemeliharaan sampai itu dilakukan (tidak lepas sendiri, supaya data baru tidak masuk ke AWS setelah rumah ditimpa).

**Yang dilakukan job (dan urutannya sengaja begini)**

- Hanya diizinkan bila `status` AWS menunjukkan situs **aktif** di AWS. Bila DNS masih ke rumah, data CT adalah yang terbaru dan penarikan ditolak sebelum membekukan atau mengubah apa pun.
- Membekukan situs di AWS (bila dicentang), lalu menerima dump dan arsip berkas ke **berkas sementara di CT** (`/var/tmp/panelvm-tarik`, 0700 milik root, nama acak buatan panel). Tiap aliran diverifikasi penuh: exit code dan trailer dari AWS, jumlah byte, **SHA-256** yang dihitung panel, ukuran di CT, dan `gzip -t`. Selama langkah ini **belum ada yang berubah di CT**.
- Dump diperiksa saat mengalir oleh penjaga kewajaran: dump yang memuat `USE`, `CREATE/DROP DATABASE`, `GRANT`, `CREATE USER`, `SET GLOBAL`, `INTO OUTFILE`, `LOAD_FILE`, atau akses ke database sistem **ditolak** sebelum menyentuh CT. Baris `INSERT` tidak diperiksa, jadi isi data client tidak memicu penolakan palsu. Ini pemeriksaan kewajaran, bukan batas keamanan mutlak (lihat SECURITY.md risiko 13).
- Baru setelah semuanya terverifikasi: cadangan database CT ke `/var/backups/panelvm/<db>-sebelum-tarik-<waktu>.sql.gz` (0600, **tidak dihapus otomatis**; hapus manual bila sudah yakin), ekstraksi berkas, lalu impor database. Berkas diekstrak **sebagai `www-data`** (hak yang sama dengan aplikasinya) hanya untuk folder yang dipilih, dengan `--no-same-owner`. Berkas dimiliki user lain (mis. root) akan gagal ditimpa dengan pesan yang menyebut `chown`; database belum disentuh pada saat itu.
- Impor gagal (mis. beda versi MySQL/MariaDB): database CT **dikembalikan otomatis dari cadangan** (tabel baru dari dump yang gagal bisa tersisa), job gagal, dan situs di AWS dibuka lagi (`tarik-batal`). Bila pengembalian juga gagal, log menyebut lokasi cadangan untuk pemulihan manual.
- Kegagalan apa pun sebelum selesai memanggil `tarik-batal`, yang membuka pembekuan di AWS dan membersihkan job. Berkas sementara di CT selalu dihapus.
- **Situs tanpa database** (data hanya di berkas PHP, mis. `store.php`): tidak perlu langkah manual. Dialog mendeteksi bahwa AWS tidak punya database, menyembunyikan pilihan database (tidak membaca database CT sama sekali), dan cukup diisi path berkas di kolom **Folder atau berkas yang ditarik**, mis. `data/store.php` atau `public/store.php`. Path itu relatif ke **folder situs** (bukan docroot). Pratinjau membandingkan jumlah berkas, ukuran, dan waktu ubah di AWS dan CT, dan memberi peringatan merah bila berkas di CT lebih baru daripada di AWS (perubahan itu akan hilang). Bila datanya SQLite, tarik juga berkas `-wal` dan `-shm` di sampingnya, dan biarkan pembekuan tercentang supaya berkasnya konsisten.
- Folder yang boleh ditarik (atau satu berkas): relatif ke folder situs, maksimal 10 path dan 5 tingkat. Ditolak: `.env*`, `.git`, `node_modules`, `vendor`, `bootstrap/cache`, `storage/framework`, `storage/logs`. Batas 2 GB per aliran.

**Keamanan dan audit**: endpoint khusus admin (dicek di server; client 403 termasuk pemilik VM), konfirmasi dengan mengetik domain dicocokkan di server, satu job per VM. Audit: `awscopy.pull-start` (siapa, situs, database, jumlah folder, "sejak", beku) dan `awscopy.pull-apply` (dicatat tepat sebelum CT diubah). Isi data, dump, dan `.env` tidak masuk log atau audit.

**Batasan**: hanya MySQL/MariaDB; dump MariaDB ke MySQL 8 (atau sebaliknya) bisa gagal di collation (dialog memperingatkan bila jenisnya berbeda). Perubahan kode yang dibuat langsung di AWS tidak ikut ditarik. Berkas yang dihapus di AWS tidak dihapus di CT (arsip hanya menambah/menimpa). Aplikasi Node dengan data di luar `/var/www` atau `/srv` tidak didukung (sama dengan Salin ke AWS).
