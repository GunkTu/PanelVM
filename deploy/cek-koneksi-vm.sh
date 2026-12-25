#!/usr/bin/env bash
# Memeriksa kenapa panel kadang bisa, kadang tidak bisa menjangkau sebuah VM.
# Jalankan di VM PANEL sebagai root:
#
#   bash deploy/cek-koneksi-vm.sh 10.0.0.5      hanya memeriksa, tidak mengubah apa pun
#   bash deploy/cek-koneksi-vm.sh --perbaiki    berhenti mengikuti pengalihan rute dari router (permanen)
#
# Membatalkan --perbaiki: hapus /etc/sysctl.d/99-panelvm-no-redirects.conf lalu restart VM panel.
set -u

CONF=/etc/sysctl.d/99-panelvm-no-redirects.conf
TRIES=5

usage() {
  echo "Pemakaian: bash $0 <IP-VM> [port]   atau   bash $0 --perbaiki" >&2
  exit 2
}

# Kartu jaringan yang punya pengaturan accept_redirects (selain all, default, lo).
interfaces() {
  local f n
  for f in /proc/sys/net/ipv4/conf/*; do
    n=${f##*/}
    case "$n" in all | default | lo | '*') continue ;; esac
    echo "$n"
  done
}

perbaiki() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "Jalankan sebagai root." >&2
    exit 1
  fi
  {
    echo "# Dibuat deploy/cek-koneksi-vm.sh: jangan mengikuti ICMP redirect dari router."
    echo "net/ipv4/conf/all/accept_redirects=0"
    echo "net/ipv4/conf/default/accept_redirects=0"
    interfaces | while read -r n; do echo "net/ipv4/conf/$n/accept_redirects=0"; done
  } >"$CONF"
  if ! sysctl -p "$CONF"; then
    echo "Sebagian pengaturan ditolak. Kirim tulisan di atas ke pengembang panel." >&2
    exit 1
  fi
  ip route flush cache
  echo
  echo "Selesai. Pengaturan disimpan di $CONF dan tetap berlaku setelah restart."
  echo "Supaya VM client juga tidak kena, matikan sekali di MikroTik:"
  echo "  /ip settings set send-redirects=no"
}

periksa() {
  local ip=$1 port=$2 rute i rc dialihkan=0 menerima=0 ok=0 bisu=0 putus=0 v f
  [[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || usage
  [[ $port =~ ^[0-9]{1,5}$ ]] || usage

  echo "== 1. Jalur dari VM panel ke $ip"
  rute=$(ip route get "$ip" 2>&1)
  echo "$rute"
  grep -q redirected <<<"$rute" && dialihkan=1

  echo
  echo "== 2. Apakah VM panel mengikuti pengalihan rute dari router? (1 = ya)"
  for f in /proc/sys/net/ipv4/conf/*/accept_redirects; do
    [ -r "$f" ] || continue
    v=$(cat "$f")
    n=${f%/accept_redirects}
    n=${n##*/}
    case "$n" in default | lo) continue ;; esac
    echo "   $n = $v"
    [ "$v" = "1" ] && menerima=1
  done

  echo
  echo "== 3. Menyambung ke SSH $ip:$port sebanyak $TRIES kali"
  for i in $(seq 1 "$TRIES"); do
    timeout 8 bash -c \
      'exec 3<>"/dev/tcp/$1/$2" || exit 4; IFS= read -r -t 5 line <&3 || exit 3; [[ $line == SSH-* ]] || exit 3' \
      _ "$ip" "$port" 2>/dev/null
    rc=$?
    case $rc in
      0) ok=$((ok + 1)); echo "   $i: SSH menjawab" ;;
      3) bisu=$((bisu + 1)); echo "   $i: tersambung, tetapi SSH diam" ;;
      *) putus=$((putus + 1)); echo "   $i: tidak tersambung" ;;
    esac
    sleep 1
  done

  echo
  echo "== 4. Alamat perangkat keras yang menjawab (bila satu jaringan)"
  ip neigh show "$ip" 2>/dev/null || true

  echo
  echo "=================== KESIMPULAN ==================="
  if [ "$dialihkan" -eq 1 ]; then
    echo "Router MENGALIHKAN jalur ke $ip (ada tulisan 'redirected' di bagian 1)."
    echo "Ini penyebab yang dicari. Jalankan:  bash $0 --perbaiki"
  elif [ "$bisu" -gt 0 ]; then
    echo "$bisu dari $TRIES percobaan tersambung tetapi SSH diam: paket balasan hilang di jalan,"
    echo "atau VM tujuan sangat sibuk."
    [ "$menerima" -eq 1 ] && echo "Coba dulu:  bash $0 --perbaiki"
    echo "Lalu matikan di MikroTik:  /ip settings set send-redirects=no"
  elif [ "$putus" -gt 0 ] && [ "$ok" -gt 0 ]; then
    echo "Putus-nyambung ($putus dari $TRIES gagal). Periksa apakah IP $ip dipakai dua perangkat:"
    echo "MAC di bagian 4 harus sama dengan MAC kartu jaringan VM itu di Proxmox."
  elif [ "$ok" -eq 0 ]; then
    echo "Sama sekali tidak tersambung. Pastikan VM menyala, IP-nya benar, SSH aktif,"
    echo "dan firewall (Proxmox/MikroTik/VM) mengizinkan port $port dari VM panel."
  else
    echo "Saat ini normal. Jalankan lagi KETIKA panel sedang menampilkan VM itu offline."
    [ "$menerima" -eq 1 ] &&
      echo "VM panel masih mengikuti pengalihan rute; aman untuk dimatikan: bash $0 --perbaiki"
  fi
}

case "${1:-}" in
  --perbaiki) perbaiki ;;
  '' | -*) usage ;;
  *) periksa "$1" "${2:-22}" ;;
esac
