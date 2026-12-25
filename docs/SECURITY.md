# Keamanan

Panel ini adalah pintu masuk ke akses root semua VM, dan terbuka ke internet lewat NPM. Dokumen ini merangkum model ancaman, kontrol yang ada beserta buktinya (test), hasil review Fase 3, dan risiko yang masih tersisa. Aturan wajib ada di `CLAUDE.md` bagian 5.

**Status:** review keamanan dilakukan sendiri oleh pengembang (bukan pihak independen). Belum ada pen-test eksternal. Jangan menganggap dokumen ini sebagai jaminan; lihat "Risiko tersisa".

## Model ancaman singkat

| Ancaman | Kontrol utama | Bukti |
|---|---|---|
| Penyerang dari internet menebak/mencuri kredensial | argon2id, password >= 12 karakter, lockout 5x/15 menit, rate limit login/2FA per IP, pesan error seragam, 2FA TOTP wajib, TOTP anti-replay atomik, recovery code argon2 sekali pakai | `test/auth.test.ts`, E2E `auth.spec.ts` |
| Pencurian sesi / CSRF / clickjacking | cookie `__Host-` `Secure` `HttpOnly` `SameSite=Strict`, token sesi acak (DB hanya menyimpan HMAC), idle 24 jam + absolut 24 jam, token CSRF terikat sesi + validasi `Origin`, CSP ketat, `frame-ancestors 'none'` | `test/auth.test.ts`, `test/security-headers.test.ts` |
| Client mengakses VM/data client lain (IDOR) | `assertVmAccess` di setiap endpoint/WS; bukan pemilik = 404; modul dimatikan = 403 (termasuk admin); role dicek di server | matriks IDOR otomatis (`test/rbac.test.ts`), E2E `isolation.spec.ts` |
| Akun disuspend masih punya akses | sesi dihapus dan terminal diputus seketika; liveness check tiap 15 detik | `test/rbac.test.ts`, E2E (terminal "Ditutup" di browser) |
| Pencurian kredensial VM | kunci SSH ed25519 per VM, AES-256-GCM (nonce unik, AAD terikat id), tidak pernah ke browser/log/audit/error, host key wajib disetujui admin dan dicek tiap koneksi | `test/secrets.test.ts`, `test/rbac.test.ts` |
| Injeksi perintah/SQL | perintah SSH = argv tetap + `shellQuote` (diuji dengan shell sungguhan), data lewat stdin, skrip shell statis; nama DB/user regex ketat + daftar terlarang; SQLite panel parameter binding | `test/shell.test.ts`, integrasi files/database/sites |
| Pemalsuan IP klien (rate limit, audit) | `TRUST_PROXY` bisa daftar IP/CIDR NPM; header dipercaya hanya dari proxy terdaftar | `test/trustproxy.test.ts` |
| Kebocoran informasi | error 500 generik, tidak ada stack/path; pino redact cookie/CSRF; password DB tidak di audit/job/notifikasi | `test/security-headers.test.ts`, test pemindaian audit/job di `databases.test.ts` |
| Kehilangan/kebocoran secret | master key terpisah dari DB, rotasi atomik teruji, DB dan backup 0600, `.env` di luar repo | `test/hardening.test.ts` |
| Penyalahgunaan terminal/unggahan | batas pesan 64 KB, maks 5 terminal per user/VM, idle 30 menit, batas upload `MAX_UPLOAD_MB`, upload streaming | `test/rbac.test.ts`, `test/integration/*` |
| Preview web disalahgunakan (XSS lintas origin, akses lintas client, link bocor) | origin preview terpisah dari panel (cookie `__Host-` tidak terkirim); host preview diambil alih sebelum hook auth sehingga `/api` di host preview menuju aplikasi, bukan panel; tujuan tunnel selalu loopback VM pemilik; kelayakan (kedaluwarsa, pemilik aktif, modul, kepemilikan VM) dicek di setiap request; alamat acak 130 bit atau alias pilihan client dengan mode kata sandi (argon2id, cookie akses HMAC terikat ke satu preview dan versi akses, dicabut saat sandi diganti, tidak diteruskan ke aplikasi), batas tebakan sandi dan alias, kedaluwarsa, bisa dicabut; pencabutan/suspend/lepas VM memutus koneksi terbuka; batas 3 preview per VM, 64 koneksi per preview; alamat tidak masuk audit log | `test/previews.test.ts` (IDOR, suspend, kedaluwarsa, `/api` di host preview, gerbang sandi, batas tebakan) |
| Penyalahgunaan akses Proxmox dari panel | hanya admin; token API terenkripsi AES-256-GCM (AAD per koneksi) dan ikut `rotate-key`, tidak pernah ke browser/log/audit; sertifikat node di-pin (SHA-256) dan diperiksa SEBELUM token dikirim; klien hanya boleh memanggil daftar endpoint tetap (tanpa DELETE/penghapusan); token dibatasi ke pool `panel` dengan peran minimal | `test/proxmox.test.ts` (pin, daftar panggilan, otorisasi, enkripsi, rotasi) |
| Salin situs ke AWS disalahgunakan atau membocorkan rahasia | semua endpoint khusus admin (dicek di server, client 403 termasuk pemilik VM); terhadap CT hanya operasi baca; kunci SSH AWS ed25519 terenkripsi AES-256-GCM (AAD `aws.key:1`), ikut rotate-key, tidak pernah ke browser/log/audit; host key AWS wajib disetujui dan diperiksa tiap koneksi; perintah ke AWS = daftar tetap + id job heksadesimal tervalidasi; isi `.env`, password, dan dump tidak masuk log/audit/job; data dialirkan tanpa disimpan; tar/dump yang gagal membatalkan job (`terapkan` tidak dipanggil) | `test/awscopy.test.ts` (otorisasi, rahasia tidak bocor, kegagalan CT/AWS, validasi input, rotasi kunci) |
| Tarik dari AWS menimpa data CT dengan data berbahaya atau salah | endpoint khusus admin dengan konfirmasi mengetik domain (dicocokkan di server); hanya bila situs aktif di AWS (selain itu ditolak sebelum mengubah apa pun); data diterima penuh ke berkas sementara di CT (0700) dan diverifikasi (trailer, byte, SHA-256, gzip) sebelum diterapkan; dump dipindai penjaga kewajaran (tolak USE/GRANT/CREATE DATABASE/OUTFILE/database sistem); database CT dicadangkan lebih dulu dan dikembalikan otomatis bila impor gagal; berkas diekstrak sebagai `www-data` hanya ke folder terpilih; path divalidasi (tanpa `..`, `.env`, `.git`, `vendor`, log/cache) | `test/awspull.test.ts` (otorisasi, konfirmasi, situs tidak aktif, checksum rusak, dump tidak wajar, impor gagal + rollback, disk penuh, penerima lama) |
| Login Google disalahgunakan (akun asing masuk, sambungan dibajak) | tidak pernah membuat akun; dicocokkan lewat ID Google (`sub`), bukan email; TOTP tetap wajib; admin dikecualikan; sambungan hanya dari sesi aktif (sesi > 10 menit harus mengetik password); `state` sekali pakai + cookie pengikat `__Host-` + PKCE + `nonce`; alamat callback tidak dicatat di log; reset password/2FA oleh admin melepas sambungan | `test/google-login.test.ts`; alur dicoba di Edge dengan halaman Google tiruan, **belum dengan Google sungguhan** |

## Kontrol per area

- **Autentikasi:** tidak ada registrasi publik (admin awal lewat CLI). Login password lalu 2FA wajib (akun tanpa 2FA hanya bisa menyelesaikan setup). Sesi `pending` tidak bisa mengakses data. Token baru dibuat setelah 2FA (anti session fixation). Deteksi login perangkat/IP baru menghasilkan notifikasi.
- **Otorisasi:** guard auth berjalan di tahap `onRequest`, **sebelum body diparse**, sehingga permintaan tanpa sesi ditolak tanpa memproses payload. Pengecekan `Origin` dan CSRF berlaku untuk semua metode yang mengubah state pada URL apa pun yang memuat `/api` (bukan hanya yang diawali `/api/`).
- **Terminal (WebSocket):** auth + cek `Origin` + kepemilikan VM terjadi sebelum upgrade; setiap pesan divalidasi zod; backpressure; keystroke tidak pernah dicatat.
- **File manager:** SFTP; path dinormalisasi di server; folder sistem tingkat atas dilindungi dari hapus/pindah/chmod rekursif; edit teks dibatasi 1 MB + deteksi biner/non-UTF-8; unduhan selalu `attachment` + `nosniff`.
- **Database manager:** SQL lewat stdin (tidak ada password di argumen proses); password dibuat panel, tampil sekali; hapus butuh konfirmasi nama di server dan UI; aksi berisiko memberi notifikasi ke admin; isi query tidak dicatat di audit.
- **Installer/situs/deploy:** katalog tetap, versi divalidasi dan harus ada di repositori VM; repositori pihak ketiga hanya dengan persetujuan eksplisit; domain divalidasi ketat; konfigurasi nginx diuji dan di-rollback; dotfile diblokir; artisan hanya daftar tetap; Git hanya `https://` tanpa kredensial; `.env` dan `storage/app` tidak ditimpa saat update.
- **Service manager:** nama unit regex ketat (tanpa awalan `-`), unit harus ada, layanan sistem hanya boleh `reload`, log maks. 500 baris.
- **Audit log:** append-only dari sisi aplikasi (trigger melarang UPDATE), kunci meta sensitif dibuang otomatis, retensi 90 hari (`AUDIT_RETENTION_DAYS`). Tidak mencatat isi file, password, atau keystroke.
- **Rate limit:** global 300/menit per IP; login dan 2FA 10/menit; ganti password 5/menit; endpoint berat (install, deploy, import/export, query, status software) lebih ketat.

## Hasil review Fase 3

Temuan yang **ditemukan dan sudah diperbaiki** selama Fase 1-3 (sebagian besar tertangkap oleh uji terhadap layanan nyata):

| # | Temuan | Perbaikan |
|---|---|---|
| 1 | Guard auth berjalan setelah body diparse (permintaan tanpa sesi tetap memicu parsing JSON) | Dipindah ke `onRequest`; test memastikan body rusak tanpa sesi = 401 |
| 2 | Pembaruan `totp_last_step` tidak atomik: dua verifikasi bersamaan dengan kode yang sama bisa lolos dua-duanya | `UPDATE ... WHERE totp_last_step < ?` + cek `changes`; test konkurensi |
| 3 | Recovery code di-HMAC dengan kunci turunan master key (rotasi kunci akan merusaknya, dan 50-bit rawan tebak offline bila DB bocor) | Diganti argon2id; konsumsi atomik; test konkurensi |
| 4 | `TRUST_PROXY=true` mempercayai semua header `X-Forwarded-For` | Bisa daftar IP/CIDR proxy; test header palsu diabaikan |
| 5 | Pengecekan Origin/CSRF hanya untuk URL berawalan `/api/` | Berlaku untuk semua metode mengubah state pada URL yang memuat `/api`; test variasi URL |
| 6 | Nama unit service `--now.service` lolos validasi (aman karena memakai `--`, tapi lemah) | Awalan `-` ditolak |
| 7 | Hak database "baca saja" tidak benar-benar membatasi (GRANT menambah) | Cabut hak lama dulu (MariaDB dan PostgreSQL) |
| 8 | Edit file mereset izin ke 0666 (perilaku ssh2) | Izin dipulihkan eksplisit |
| 9 | Deploy pertama Laravel melewatkan `storage/app` (placeholder dianggap deploy sebelumnya) | "Update" hanya bila `artisan` sudah ada |
| 10 | `ssh2` (CommonJS) gagal diimpor di Node ESM produksi | Default import; terdeteksi smoke test build |
| 11 | User PostgreSQL berawalan `pg_` gagal dengan pesan tidak jelas | Ditolak lebih awal dengan pesan jelas |
| 12 | Rotasi key membandingkan string base64 (padding bisa berbeda) | Dibandingkan sebagai byte |

Pemeriksaan tanpa temuan: tidak ada SQL dengan interpolasi (grep), tidak ada `child_process`/`eval` di server, tidak ada sink XSS di frontend (`dangerouslySetInnerHTML`/`innerHTML`), tidak ada token di URL, tidak ada `localStorage`, path traversal pada penyajian SPA mengembalikan halaman SPA (bukan file), file DB tidak tersaji, `npm audit`: 0 vulnerability.

## Risiko tersisa dan keterbatasan

1. **Bukan pen-test independen.** Review dilakukan oleh pengembang; ada kemungkinan celah yang terlewat. Pertimbangkan review pihak ketiga sebelum membuka panel ke banyak pengguna.
2. **Admin dan client punya root di VM masing-masing**; semua fitur beroperasi sebagai root di VM tujuan. Batas keamanan ada pada isolasi antar akun dan antar VM di panel, serta firewall jaringan (belum diuji; lihat DEPLOY.md).
3. **`style-src 'unsafe-inline'`** masih diizinkan karena xterm.js memakai style dinamis (script tetap `'self'` saja, tanpa `unsafe-inline`).
4. **Kompromi VM panel = kompromi semua VM**: master key, kunci SSH terenkripsi, dan akses jaringan ada di VM itu. Jaga VM panel minimal (tanpa layanan lain), perbarui rutin, batasi SSH ke jaringan admin, dan pakai firewall keluar.
5. **Pasangan kunci SSH panel** ada di DB (terenkripsi). Admin bisa membuka terminal ke semua VM (sengaja; tercatat di audit).
6. Pemasangan dan deploy berjalan lama di latar belakang dan tidak bisa dibatalkan dari UI.
7. Pengelolaan database tidak mencakup MySQL Oracle/versi lain yang belum diuji, dan PostgreSQL "baca saja" hanya mencakup tabel yang ada saat ini.
8. **Belum diuji di lingkungan nyata:** firewall Proxmox/MikroTik, NPM + HTTPS, systemd (unit dan service manager), Debian, repositori PHP Sury, Laravel asli. Lihat daftar di DEPLOY.md.
9. Satu kali percobaan login yang salah tetap menjalankan satu verifikasi argon2 (disamakan waktunya untuk email yang tidak ada), sehingga banjir percobaan login tetap membebani CPU sampai rate limit per IP menahannya.
10. **Preview web membuka sebagian aplikasi di VM ke internet.** Siapa pun yang memegang link bisa melihat aplikasinya selama berlaku. Client punya root di VM-nya sehingga bisa menyajikan konten apa saja di domain `PREVIEW_BASE_DOMAIN` (mis. halaman palsu). Mitigasi: hanya pemilik VM yang bisa membuat, batas jumlah, kedaluwarsa otomatis, audit pembuatan/pencabutan, dan admin bisa mencabut dari menu *Preview Live*. Karena origin preview berbeda dari panel, kontennya tidak bisa memakai sesi panel. Alias pilihan client dengan akses publik mudah ditebak (sengaja, atas permintaan pemilik); gunakan mode kata sandi untuk isi yang tidak untuk umum.
11. **Panel yang dibobol bisa memerintah Proxmox sebatas hak token.** Token dibatasi ke pool `panel` (hak `VM.Allocate` di Proxmox juga mencakup hapus VM; larangan hapus ditegakkan oleh kode panel, bukan oleh Proxmox). Jaga VM panel, batasi firewall hanya VM panel ke port 8006, dan hapus token di Proxmox bila dicurigai bocor. Panel kini bisa MEMBUAT dan MENYALAKAN VM (hanya admin, satu per satu per koneksi, tervalidasi terhadap Proxmox), jadi panel yang dibobol dapat menghabiskan sumber daya cluster dengan banyak VM; panggilan stop/shutdown/reboot/delete/migrate tetap tidak ada di daftar yang diizinkan. Belum diuji terhadap Proxmox nyata; lihat `docs/PROXMOX.md`.


12. **Salin ke AWS memindahkan isi situs (termasuk `.env`) ke server lain.** Panel yang dibobol bisa mengirim data situs ke AWS bila kunci AWS ada di DB panel (terenkripsi dengan master key yang ada di VM yang sama). Mitigasi: kunci SSH AWS dibatasi `restrict,command` di sisi AWS (hanya perintah kontrak), ACL Tailscale (VM panel boleh ke AWS port 22; AWS tidak boleh memulai koneksi ke rumah), dan hanya admin yang bisa memicu. `.env` melintas panel di memori saja. Belum diuji dengan penerima AWS nyata.

13. **Tarik dari AWS membuat data dari server lain masuk ke CT sebagai root database.** Dump dari AWS diimpor lewat klien database sebagai root (soket), sama seperti fitur Import database; penjaga kewajaran hanya menolak pola umum yang berbahaya dan **bukan batas mutlak** (pemeriksaan per baris bisa dilewati oleh dump yang sengaja dirancang, mis. pernyataan yang dipecah antar baris). Batas sebenarnya: AWS adalah server milik sendiri di Tailscale, kunci SSH panel di AWS dibatasi `restrict,command`, dan database CT dicadangkan sebelum ditimpa. Siapa pun yang menguasai AWS bisa mengisi database CT dengan isi apa pun lewat fitur ini; bila AWS diduga dibobol, jangan menarik data darinya. Berkas diekstrak sebagai `www-data`, jadi tarball berbahaya tidak bisa menulis di luar hak aplikasi itu sendiri, tetapi bisa menimpa berkas aplikasi di folder terpilih (karena itu folder kode seperti `vendor` ditolak dan folder yang dipilih sebaiknya hanya folder unggahan). Belum diuji dengan penerima AWS nyata.
14. **Login Google** (bila diaktifkan) menambah satu pintu masuk; password tetap berlaku. Bila aplikasi authenticator pengguna menyinkronkan kodenya ke akun Google yang sama, pembobolan akun Google itu bisa membuka kedua faktor sekaligus. Panel mengingatkan pengguna, tetapi tidak bisa memaksa.

15. **Port akses tambahan membuka web langsung lewat IP VM**, melewati NPM (tanpa TLS dan tanpa aturan akses di NPM). Proyek Node.js/Python tanpa domain, yang dulu hanya mendengarkan di `127.0.0.1`, kini bawaannya mendapat port di jaringan; pengguna bisa memilih *Tanpa port tambahan*. Panel tidak mengubah firewall, jadi siapa yang bisa menjangkau port itu ditentukan firewall VM/Proxmox/router. Endpoint `POST /api/vms/:vmId/sites/:siteId/port` memakai `assertVmAccess(..., 'sites')`, rate limit, dan audit `site.port` (`test/web-ports.test.ts`). Penanda tutorial (`POST /api/auth/tour`) hanya mengubah akun yang sedang login (`test/user-tour.test.ts`).

## Dependensi

`npm audit` (25 Desember 2026, setelah `npm audit fix`): tersisa **2 moderate** (`glob`/`minimatch`, dibawa `@fastify/static` 10; perbaikannya butuh naik versi major). Keduanya hanya dipakai saat startup untuk mendaftar berkas web hasil build, tanpa input pengguna. Jalankan `npm audit` berkala. Dependensi runtime beserta alasannya:

| Paket | Fungsi | Catatan |
|---|---|---|
| fastify, @fastify/helmet, @fastify/cookie, @fastify/rate-limit, @fastify/websocket | HTTP, header keamanan, cookie, rate limit, terminal | ditetapkan CLAUDE.md |
| @fastify/static | Menyajikan SPA dari origin yang sama (tanpa CORS) | tambahan; dibutuhkan CLAUDE.md 5.6 |
| zod | Validasi semua input | ditetapkan |
| better-sqlite3, argon2, otplib, ssh2 | DB panel, hash password/recovery code, TOTP, SSH/SFTP | ditetapkan |
| react, react-dom, react-router-dom, @tanstack/react-query | SPA | ditetapkan |
| @xterm/xterm, @xterm/addon-fit, @xterm/addon-web-links | Terminal di browser | ditetapkan |
| lucide-react | Ikon antarmuka (SVG inline, tanpa permintaan jaringan) | redesain UI |
| @fontsource-variable/inter | Font Inter dilayani dari origin sendiri (CSP `font-src 'self'`, tanpa CDN) | redesain UI |
| qrcode | QR untuk setup 2FA | tambahan; menghindari mengetik secret manual |
| vite, tailwindcss, @tailwindcss/vite, @vitejs/plugin-react | Build dan styling | ditetapkan |
| vitest, jsdom, @testing-library/*, @playwright/test | Test (unit/integrasi/komponen/E2E) | ditetapkan; Playwright untuk E2E fase akhir |
| eslint, typescript-eslint, prettier, tsx, typescript | Lint, format, TypeScript, eksekusi dev | ditetapkan/pelengkap |

Catatan: `nodemailer` tidak dipasang karena email tidak dipakai (keputusan pemilik). `@fastify/csrf-protection` tidak dipakai; diganti token CSRF terikat sesi (HMAC) yang dibolehkan CLAUDE.md ("atau mekanisme setara"). TypeScript yang terpasang 6.0.x (bukan 7.x) karena peer dependency `typescript-eslint`.

## Cara memverifikasi ulang

```
npm run lint && npm run typecheck && npm test        # termasuk matriks IDOR dan test negatif
npm run e2e                                          # alur nyata di browser
npm audit
```

Saat menambah endpoint baru: panggil `assertVmAccess`, pasang guard `onRequest`, tambahkan ke matriks IDOR di `test/rbac.test.ts`, dan tambahkan test input berbahaya.

_Catatan UI:_ latar area konten memakai `#f4f6fa` (abu sangat muda) dengan kartu putih, sedikit menyimpang dari "area konten putih" di CLAUDE.md 8 demi kedalaman visual. Teks kuning tidak dipakai di latar putih; tombol utama kuning bersama teks biru tua.
