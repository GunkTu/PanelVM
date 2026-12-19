-- Status perangkat /dev/net/tun di VM/CT: NULL = belum diketahui, 1 = ada, 0 = tidak ada.
-- Diperbarui saat halaman Akses Remote membaca status; dipakai menyembunyikan menu Akses Remote untuk client pada CT tanpa TUN.
ALTER TABLE vms ADD COLUMN tun_ok INTEGER CHECK (tun_ok IN (0, 1));
