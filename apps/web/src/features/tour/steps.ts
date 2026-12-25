import type { Modules, Vm } from '../../lib/types';

export interface TourStep {
  id: string;
  title: string;
  body: string;
  /** Halaman yang dibuka untuk langkah ini. */
  path?: string;
  /** Nilai `data-tour` pada elemen yang disorot; tanpa target, kartu tampil di tengah. */
  target?: string;
  /** Target ada di sidebar (di layar kecil menunya dibuka dulu). */
  sidebar?: boolean;
}

/** Susun langkah tutorial sesuai VM yang dimiliki dan modul yang aktif di VM itu. */
export function buildSteps(vm: Vm | null): TourStep[] {
  const has = (m: keyof Modules) => !!vm?.modules[m];
  const base = vm ? `/vms/${vm.id}` : '/vms';
  const steps: TourStep[] = [
    {
      id: 'welcome',
      title: 'Selamat datang di Panel VM',
      body: 'Dari sini Anda mengelola VM lewat browser: memasang web, mengurus file dan database, dan membuka terminal. Tutorial ini singkat dan bisa dilewati kapan saja.',
      path: '/vms',
    },
    {
      id: 'vms',
      title: 'VM Saya',
      body: vm
        ? 'Semua VM milik Anda ada di sini. Pilih salah satu untuk mulai bekerja.'
        : 'VM milik Anda akan muncul di sini. Saat ini belum ada; hubungi admin agar akun Anda dihubungkan ke VM.',
      path: '/vms',
      target: 'nav-vms',
      sidebar: true,
    },
  ];
  if (vm)
    steps.push({
      id: 'active-vm',
      title: 'VM yang sedang dibuka',
      body: 'Nama dan status VM selalu terlihat di sini. Titik hijau berarti VM menyala dan bisa dijangkau.',
      path: base,
      target: 'active-vm',
      sidebar: true,
    });
  if (has('software'))
    steps.push({
      id: 'software',
      title: 'Apa yang perlu dipasang dulu?',
      body: has('sites')
        ? 'Kalau memakai Deploy Otomatis: tidak perlu memasang apa pun, panel memeriksa proyek Anda dan memasang sendiri yang kurang. Kalau ingin memasang manual, buka Aplikasi dengan urutan: Nginx, PHP, MariaDB (database), lalu Composer. Node.js atau Python hanya bila proyek Anda memakainya.'
        : 'Pasang kebutuhan VM di sini, misalnya Nginx (web server), PHP, MariaDB (database), atau Node.js.',
      path: base,
      target: 'nav-software',
      sidebar: true,
    });
  if (has('sites')) {
    const deploy = `${base}/websites?tab=auto`;
    steps.push(
      {
        id: 'websites',
        title: 'Memasang web: menu Website',
        body: 'Ini jalan tercepat. Deploy Otomatis mengenali proyek Laravel, PHP, HTML biasa, Node.js, dan Python.',
        path: deploy,
        target: 'nav-websites',
        sidebar: true,
      },
      {
        id: 'name',
        title: '1. Beri nama proyek',
        body: 'Pakai huruf kecil, angka, atau tanda minus. Contoh: toko-saya.',
        path: deploy,
        target: 'auto-name',
      },
      {
        id: 'source',
        title: '2. Masukkan source code',
        body: 'Unggah arsip .zip atau .tar.gz, atau tempel URL repositori Git (https). Folder vendor dan node_modules tidak perlu ikut.',
        path: deploy,
        target: 'auto-source',
      },
      {
        id: 'analyze',
        title: '3. Analisis, tinjau, lalu deploy',
        body: 'Klik Analisis source. Panel menampilkan rencananya: isi domain, atur port (web kedua otomatis mendapat port 8001), lalu klik Deploy sekarang. Belum ada yang dipasang sebelum Anda menekan Deploy.',
        path: deploy,
        target: 'auto-analyze',
      },
      {
        id: 'update',
        title: 'Memperbarui web',
        body: 'Ada versi baru? Di halaman ini, pada daftar "Proyek di VM ini", klik Perbarui. File .env dan data Anda tidak ditimpa.',
        path: deploy,
      },
    );
  }
  if (has('database'))
    steps.push({
      id: 'database',
      title: 'Database',
      body: 'Deploy Otomatis membuat database Laravel sendiri. Untuk kebutuhan lain, buat database dan user di sini. Password hanya ditampilkan satu kali, jadi simpan baik-baik.',
      path: base,
      target: 'nav-databases',
      sidebar: true,
    });
  if (has('files'))
    steps.push({
      id: 'files',
      title: 'File Manager',
      body: 'Unggah, unduh, dan edit file di VM langsung dari browser, tanpa aplikasi tambahan.',
      path: base,
      target: 'nav-files',
      sidebar: true,
    });
  if (has('terminal'))
    steps.push({
      id: 'terminal',
      title: 'Terminal',
      body: 'Terminal dengan akses root penuh ke VM Anda. Hati-hati dengan perintah yang menghapus.',
      path: base,
      target: 'nav-terminal',
      sidebar: true,
    });
  steps.push({
    id: 'done',
    title: 'Selesai, selamat mencoba',
    body: 'Tutorial ini bisa diulang kapan saja lewat tombol tanda tanya di kanan atas.',
    path: has('sites') ? `${base}/websites?tab=auto` : base,
    target: 'help',
  });
  return steps;
}
