# Skenario Failover: Rumah ke AWS

Melengkapi [ALUR-MIGRASI-CT.md](ALUR-MIGRASI-CT.md). Yang dipindah hanya isi CT (berkas, database, `.env`). Panel VM di rumah tidak ikut.

## 1. Gambaran

```
NORMAL    Pengunjung → Cloudflare → IP rumah → router → NPM → CT:80
BACKUP    Pengunjung → Cloudflare → IP publik AWS → Nginx AWS (80/443) → situs

Kelola    Laptop ──Tailscale──► AWS  (panel :9000, port situs :8001+, SSH)
Data      CT rumah ──Tailscale──► AWS  (rsync + dump database)
```

Yang dialihkan hanya **record DNS di Cloudflare**. Router, NPM, dan CT di rumah tidak diubah. Karena record berawan oranye, pengunjung tidak menunggu propagasi DNS.

Tombol ada di panel AWS, jadi tetap bisa dipakai saat rumah mati total. IP publik AWS dibaca saat tombol ditekan (dan saat server boot bila mode aktif), jadi IP yang berganti tidak masalah.

### Port

| Port | Fungsi | Dibuka di Security Group? |
|---|---|---|
| 80, 443 | Pengunjung (lewat Cloudflare), dipilah menurut domain | Ya, hanya dari [IP Cloudflare](https://www.cloudflare.com/ips-v4) |
| 22 | SSH | Hanya "My IP", atau tutup setelah SSH via Tailscale terbukti jalan |
| 8001-8999 | Satu port per situs, untuk cek/uji lewat Tailscale | Tidak |
| 9000 | Panel (hanya mendengarkan di IP Tailscale) | Tidak |

Port per situs tidak bisa dipakai pengunjung: mereka mengetik domain tanpa port, dan proxy Cloudflare hanya meneruskan port tertentu.

## 2. Persiapan sekali saja

1. **Tailscale:** login server (tautan dari `sudo tailscale up`), lalu di admin console Tailscale pilih *Disable key expiry* untuk `aws-backup`. Tanpa itu server cadangan bisa lepas dari tailnet diam-diam.
2. **Panel:** buka `http://<IP-TAILSCALE-AWS>:9000`. Password awal: `sudo cat /root/panel-password.txt`, lalu ganti di halaman Pengaturan.
3. **Security Group** (console AWS): sesuai tabel port.
4. **Versi PHP:** cek `php -v` di CT rumah. Bila bukan 8.5: `sudo PHP_VERSIONS="8.3" bash ~/panel-setup/install.sh`.
5. **Per situs, di panel:**
   - Buat situs (nama, jenis, domain).
   - Unggah `.env` dari rumah lewat menu Berkas. `APP_KEY` harus sama.
   - Klik **Buat database dari .env**. Nama database mengikuti `.env`, `DB_HOST` diarahkan ke `127.0.0.1`. Bila `.env` memakai user `root`, panel membuat user khusus.
   - Tempel **Cloudflare Origin Certificate** (Cloudflare > SSL/TLS > Origin Server > Create Certificate). Gratis, masa berlaku panjang, tidak perlu diperpanjang seperti Let's Encrypt.
6. **Token Cloudflare:** My Profile > API Tokens > template *Edit zone DNS*, pilih zona client. Isi di halaman Pengaturan. Panel menyimpan satu token.
7. **Sinkronisasi dari CT rumah** (lihat bagian 3).
8. **Latihan:** alihkan satu domain yang tidak penting, buka dari data seluler, lalu kembalikan.

## 3. Sinkronisasi data

CT rumah perlu Tailscale. Untuk CT unprivileged, tambahkan di host Proxmox pada `/etc/pve/lxc/<CTID>.conf`, lalu restart CT:

```
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

Di CT: pasang Tailscale dan `rsync`, buat kunci dengan `ssh-keygen -t ed25519`, tambahkan public key-nya ke `~/.ssh/authorized_keys` di AWS (jangan salin `Thegt.pem` ke CT). Hubungkan sekali dengan `ssh ubuntu@<IP-TAILSCALE-AWS>` untuk menyimpan host key.

Salin folder `sync/` ke CT, buat `/etc/sync-aws.conf` dari contohnya, lalu jadwalkan:

```
0 2 * * * root bash /opt/sync/sync-dari-rumah.sh /etc/sync-aws.conf >> /var/log/sync-aws.log 2>&1
```

**Keamanan:** kunci itu memberi hak root di AWS, dan CT ikut masuk tailnet. Batasi dengan ACL Tailscale supaya CT hanya bisa menjangkau AWS port 22, bukan perangkat lain.

## 4. Skenario A: perbaikan terencana

1. Nyalakan instance AWS (bila dimatikan).
2. Di Laravel rumah: `php artisan down` supaya tidak ada data baru.
3. Jalankan `sync-dari-rumah.sh` sekali lagi.
4. Panel > Dasbor: klik port tiap situs untuk memastikan tampil. Panel > Failover: cek kolom *Respons lokal* dan *SSL asli*.
5. **Alihkan ke AWS.** Worker dan scheduler Laravel ikut menyala.
6. Cek situs dari ponsel (data seluler), lalu mulai perbaiki rumah.

## 5. Skenario B: rumah mati mendadak

1. Nyalakan instance AWS, buka panel lewat Tailscale.
2. **Alihkan ke AWS.**

Data yang tersedia hanya sampai sinkronisasi terakhir yang berhasil. Bila instance biasa dimatikan, sync malam tidak jalan: nyalakan berkala, atau biarkan menyala kalau data client sering berubah. Instance yang *stop* tetap kena biaya disk.

## 6. Kembali ke rumah

1. Hidupkan CT rumah dan pastikan sehat (`curl -I -H "Host: <DOMAIN>" http://<IP-CT>/`). DNS masih ke AWS.
2. Di CT: `bash sync-ke-rumah.sh /etc/sync-aws.conf`. Script menahan kedua sisi, membackup database rumah, menarik data dari AWS, lalu meminta Anda menekan **Kembalikan ke rumah**.
3. Cek dari data seluler. Instance boleh dimatikan.

**Jangan** menekan *Kembalikan ke rumah* sebelum langkah 2 bila situs menerima data (pesanan, pendaftaran): data yang masuk selama di AWS akan tertinggal.

Bila IP publik rumah berubah selama perbaikan, isi dulu kolom *IP publik rumah*. Perubahan kode yang dibuat langsung di AWS tidak ikut ditarik.

## 7. Batasan dan yang belum diuji

- Sudah diuji di server: login, buat/hapus situs PHP dan Node, file manager, database, import.
- Logika pengalihan DNS diuji dengan **API Cloudflare tiruan**, belum dengan akun asli.
- Script `sync/` **belum diuji**, karena CT rumah belum terhubung.
- Situs Laravel sungguhan beserta worker-nya belum diuji.
- Aplikasi Node yang punya cron internal tetap menjalankannya saat standby. Pastikan tidak mengirim email atau tagihan ganda.
- Database yang didukung: MariaDB/MySQL. Bila ada yang memakai PostgreSQL, perlu ditambahkan.
