import type { Client as SshClient } from 'ssh2';
import { AppError } from '../../errors.js';
import { execRemote, type ExecOptions } from '../../ssh/exec.js';
import {
  CATALOG,
  PHP_OPTIONAL_EXTENSIONS,
  PHP_VERSION,
  PG_VERSION,
  phpPackages,
  type ItemId,
} from './catalog.js';
import type { JobControl } from '../jobs/service.js';
import type { OsInfo } from './status.js';

export interface Step {
  title: string;
  argv: string[];
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  /** Bila gagal hanya dicatat sebagai peringatan (mis. systemctl di VM tanpa systemd). */
  tolerateFail?: boolean;
  /** Pesan peringatan khusus bila langkah `tolerateFail` gagal (menggantikan pesan umum). */
  failNote?: string;
  /** Dipanggil bila langkah `tolerateFail` gagal, supaya pemanggil bisa memberi tahu pengguna. */
  onFail?: () => void;
  /** Jangan cetak perintah lengkap di log (mis. skrip panjang atau URL). */
  hideCommand?: boolean;
  /** Pemeriksaan prasyarat sebelum langkah ini; bila belum terpenuhi, job berhenti menunggu pengguna. */
  gate?: Gate;
  /** Menilai kode keluar selain 0 dari keluaran perintah; `null` = perlakukan sebagai gagal biasa. */
  judge?: (code: number, output: string) => ExitVerdict | null;
}

/** `warn` = lanjutkan dengan catatan; `fail` = gagal dengan pesan khusus untuk pengguna. */
export type ExitVerdict = { warn: string } | { fail: string };

/** Batas keluaran yang disimpan untuk `judge`. */
const JUDGE_OUTPUT_LIMIT = 2 * 1024 * 1024;

export interface Gate {
  title: string;
  /** Perintah pemeriksa: kode keluar 0 = prasyarat terpenuhi. Keluarannya ikut ke pesan untuk pengguna. */
  argv: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Pesan tindakan untuk pengguna (Bahasa Indonesia: apa yang terjadi + langkah berikutnya). */
  message: (detail: string) => string;
  /** Pesan galat bila pengguna membatalkan. */
  cancelMessage: string;
}

export interface InstallRequest {
  item: ItemId;
  version?: string;
  extensions?: string[];
}

const APT_ENV = {
  DEBIAN_FRONTEND: 'noninteractive',
  NEEDRESTART_MODE: 'a',
  APT_LISTCHANGES_FRONTEND: 'none',
};
const APT_TIMEOUT = 30 * 60_000;

const apt = (title: string, args: string[]): Step => ({
  title,
  argv: ['apt-get', ...args],
  env: APT_ENV,
  timeoutMs: APT_TIMEOUT,
});
/**
 * `--allow-releaseinfo-change` menerima perubahan metadata repositori (Label, Version, dll.) tanpa pertanyaan
 * interaktif. Tanpa ini, repositori pihak ketiga yang mengganti labelnya (mis. PPA PHP Ondrej yang kini berlabel
 * "deprecated") membuat `apt-get update` gagal (kode 100) dan menggagalkan SEMUA pemasangan dari panel. Tanda tangan
 * repositori tetap diverifikasi; hanya pemberitahuan perubahan metadata yang dilewati.
 */
export const aptUpdate = (): Step =>
  apt('Perbarui daftar paket', [
    'update',
    '-q',
    '--allow-releaseinfo-change',
    '-o',
    'Dpkg::Progress-Fancy=0',
  ]);
export const aptInstall = (title: string, pkgs: string[]): Step =>
  apt(title, [
    'install',
    '-y',
    '-q',
    '-o',
    'Dpkg::Progress-Fancy=0',
    '-o',
    'Dpkg::Options::=--force-confold',
    ...pkgs,
  ]);
const enableService = (service: string): Step => ({
  title: `Aktifkan layanan ${service}`,
  argv: ['systemctl', 'enable', '--now', service],
  tolerateFail: true,
});

/** Skrip statis installer Composer resmi dengan verifikasi checksum SHA-384 (tanpa interpolasi). */
export const COMPOSER_SCRIPT = `set -e
cd /tmp
EXPECTED="$(curl -fsSL https://composer.github.io/installer.sig)"
curl -fsSL -o composer-setup.php https://getcomposer.org/installer
ACTUAL="$(php -r "echo hash_file('sha384', 'composer-setup.php');")"
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Checksum installer Composer tidak cocok, dibatalkan." >&2
  rm -f composer-setup.php
  exit 1
fi
php composer-setup.php --quiet --install-dir=/usr/local/bin --filename=composer
rm -f composer-setup.php
composer --version
`;

const PHP_KEYRING = '/usr/share/keyrings/debsuryorg-archive-keyring.gpg';

/** Sumber PHP lama (PPA ondrej/php dan php.list buatan panel). Dibuang agar tidak bertabrakan dengan yang baru. */
export const REMOVE_OLD_PHP_SOURCES =
  'cd /etc/apt/sources.list.d && rm -f -- ondrej-ubuntu-php-*.list ondrej-ubuntu-php-*.sources ondrej-ubuntu-php-*.save php.list';

/**
 * Tulis sumber deb.sury.org (isi dari stdin), muat daftar paketnya, lalu pastikan versi PHP memang bertambah.
 * `apt-get update` tetap keluar 0 walau sebuah sumber gagal dimuat atau kosong, jadi hasilnya harus diperiksa
 * (OS bawaan hanya punya satu versi PHP). Bila gagal, sumber yang baru ditulis dibuang lagi.
 */
export const PHP_REPO_SCRIPT = `set -e
f=/etc/apt/sources.list.d/php.sources
cat > "$f"
list() { apt-cache search --names-only '^php[0-9]+\\.[0-9]+-fpm$' | cut -d- -f1 | sort -V; }
if apt-get update -q --allow-releaseinfo-change && [ "$(list | wc -l)" -ge 2 ]; then
  echo "Versi PHP yang tersedia sekarang: $(list | tr '\\n' ' ')"
  exit 0
fi
rm -f "$f"
apt-get update -q --allow-releaseinfo-change >/dev/null 2>&1 || true
echo "Repositori PHP tidak memberi versi tambahan, jadi dilepas lagi. Periksa baris W: atau E: di atas: biasanya VM tidak bisa menjangkau packages.sury.org, atau rilis OS ini belum didukung." >&2
exit 1
`;

/** Paket yang harus ada setelah langkah selesai (diperiksa ulang lewat dpkg). */
export interface Plan {
  steps: Step[];
  verifyPackages: string[];
}

export function buildPlan(
  req: InstallRequest,
  os: OsInfo,
  ctx: { phpVersions: string[]; pgVersions: string[]; phpOptionalAvailable?: Set<string> },
): Plan {
  if (!os.supported) {
    throw new AppError(
      400,
      'os_unsupported',
      `OS VM ini (${os.pretty || 'tidak dikenal'}) belum didukung installer panel. Yang didukung: Debian dan Ubuntu.`,
    );
  }
  switch (req.item) {
    case 'base-tools':
      return {
        steps: [aptUpdate(), aptInstall('Pasang alat dasar', CATALOG['base-tools'].packages)],
        verifyPackages: ['unzip', 'zip', 'curl', 'git', 'rsync'],
      };

    case 'nginx':
      return {
        steps: [aptUpdate(), aptInstall('Pasang Nginx', ['nginx']), enableService('nginx')],
        verifyPackages: ['nginx'],
      };

    case 'apache':
      return {
        steps: [aptUpdate(), aptInstall('Pasang Apache', ['apache2']), enableService('apache2')],
        verifyPackages: ['apache2'],
      };

    case 'redis':
      return {
        steps: [
          aptUpdate(),
          aptInstall('Pasang Redis', ['redis-server']),
          enableService('redis-server'),
        ],
        verifyPackages: ['redis-server'],
      };

    case 'cron':
      return {
        steps: [aptUpdate(), aptInstall('Pasang cron', ['cron']), enableService('cron')],
        verifyPackages: ['cron'],
      };

    case 'nodejs':
      return {
        steps: [aptUpdate(), aptInstall('Pasang Node.js dan npm', CATALOG.nodejs.packages)],
        verifyPackages: ['nodejs', 'npm'],
      };

    case 'python':
      return {
        steps: [aptUpdate(), aptInstall('Pasang Python 3', CATALOG.python.packages)],
        verifyPackages: ['python3', 'python3-venv', 'python3-pip'],
      };

    case 'tailscale': {
      // Repositori resmi Tailscale per distro dan codename (Debian/Ubuntu). Nilai berasal dari /etc/os-release
      // dan divalidasi regex sebelum dipakai di URL.
      if (!/^(debian|ubuntu)$/.test(os.id) || !/^[a-z]+$/.test(os.codename))
        throw new AppError(
          400,
          'tailscale_os',
          `Tailscale dipasang dari repositori resmi per versi OS, tetapi versi OS VM ini (${os.pretty || 'tidak dikenal'}) tidak terbaca dengan jelas. Pasang manual lewat terminal mengikuti panduan di tailscale.com/download.`,
        );
      const base = `https://pkgs.tailscale.com/stable/${os.id}/${os.codename}`;
      const keyring = '/usr/share/keyrings/tailscale-archive-keyring.gpg';
      const list = '/etc/apt/sources.list.d/tailscale.list';
      const fetch = (title: string, url: string, out: string): Step => ({
        title,
        argv: [
          'sh',
          '-c',
          'curl -fsSL --proto "=https" --tlsv1.2 --max-time 60 -o "$1" "$2" || { rc=$?; echo "Gagal mengunduh dari repositori Tailscale (kode curl $rc). Kode 22 = repositori untuk versi OS ini tidak ditemukan; kode 6, 7, atau 28 = jaringan atau DNS VM bermasalah (coba: ping pkgs.tailscale.com)."; exit 1; }',
          'sh',
          out,
          url,
        ],
        timeoutMs: 120_000,
      });
      return {
        steps: [
          {
            title: 'Periksa curl terpasang',
            argv: [
              'sh',
              '-c',
              'command -v curl >/dev/null || { echo "curl belum terpasang di VM. Pasang Alat dasar lewat menu Aplikasi dulu, lalu ulangi."; exit 1; }',
            ],
          },
          { title: 'Siapkan folder keyring', argv: ['mkdir', '-p', '--', '/usr/share/keyrings'] },
          fetch('Unduh kunci repositori Tailscale', `${base}.noarmor.gpg`, keyring),
          fetch('Unduh daftar sumber paket Tailscale', `${base}.tailscale-keyring.list`, list),
          aptUpdate(),
          aptInstall('Pasang Tailscale', ['tailscale']),
          enableService('tailscaled'),
        ],
        verifyPackages: ['tailscale'],
      };
    }

    case 'cloudflared': {
      // Repositori resmi Cloudflare (pkg.cloudflare.com) berlaku untuk semua rilis Debian/Ubuntu ("any main").
      const keyring = '/usr/share/keyrings/cloudflare-main.gpg';
      const list = '/etc/apt/sources.list.d/cloudflared.list';
      return {
        steps: [
          {
            title: 'Periksa curl terpasang',
            argv: [
              'sh',
              '-c',
              'command -v curl >/dev/null || { echo "curl belum terpasang di VM. Pasang Alat dasar lewat menu Aplikasi dulu, lalu ulangi."; exit 1; }',
            ],
          },
          { title: 'Siapkan folder keyring', argv: ['mkdir', '-p', '--', '/usr/share/keyrings'] },
          {
            title: 'Unduh kunci repositori Cloudflare',
            argv: [
              'sh',
              '-c',
              'curl -fsSL --proto "=https" --tlsv1.2 --max-time 60 -o "$1" https://pkg.cloudflare.com/cloudflare-main.gpg || { rc=$?; echo "Gagal mengunduh kunci dari pkg.cloudflare.com (kode curl $rc). Kode 6, 7, atau 28 = jaringan atau DNS VM bermasalah (coba: ping pkg.cloudflare.com)."; exit 1; }',
              'sh',
              keyring,
            ],
            timeoutMs: 120_000,
          },
          {
            title: 'Tulis daftar sumber paket Cloudflare',
            argv: ['tee', list],
            stdin: `deb [signed-by=${keyring}] https://pkg.cloudflare.com/cloudflared any main\n`,
          },
          aptUpdate(),
          aptInstall('Pasang cloudflared', ['cloudflared']),
        ],
        verifyPackages: ['cloudflared'],
      };
    }

    case 'fail2ban':
      return {
        steps: [
          aptUpdate(),
          aptInstall('Pasang Fail2ban', ['fail2ban']),
          enableService('fail2ban'),
        ],
        verifyPackages: ['fail2ban'],
      };

    case 'mariadb':
      return {
        steps: [
          aptUpdate(),
          aptInstall('Pasang MariaDB', CATALOG.mariadb.packages),
          enableService('mariadb'),
        ],
        verifyPackages: ['mariadb-server'],
      };

    case 'mysql':
      return {
        steps: [
          aptUpdate(),
          aptInstall('Pasang MySQL', CATALOG.mysql.packages),
          enableService('mysql'),
        ],
        verifyPackages: ['mysql-server'],
      };

    case 'postgresql': {
      if (!req.version || !PG_VERSION.test(req.version) || !ctx.pgVersions.includes(req.version)) {
        throw new AppError(
          400,
          'pg_version',
          `Versi PostgreSQL tidak tersedia di repositori VM ini. Pilih salah satu: ${ctx.pgVersions.join(', ') || '(tidak ada)'}.`,
        );
      }
      return {
        steps: [
          aptUpdate(),
          aptInstall(`Pasang PostgreSQL ${req.version}`, [`postgresql-${req.version}`]),
          enableService('postgresql'),
        ],
        verifyPackages: [`postgresql-${req.version}`],
      };
    }

    case 'php': {
      const v = req.version ?? '';
      if (!PHP_VERSION.test(v) || !ctx.phpVersions.includes(v)) {
        throw new AppError(
          400,
          'php_version',
          `Versi PHP ${v || '(kosong)'} tidak tersedia di repositori VM ini. Tersedia: ${ctx.phpVersions.join(', ') || '(tidak ada)'}. Untuk versi lain, aktifkan repositori PHP tambahan dulu.`,
        );
      }
      const extras = [...new Set(req.extensions ?? [])];
      for (const e of extras) {
        if (!(PHP_OPTIONAL_EXTENSIONS as readonly string[]).includes(e))
          throw new AppError(400, 'php_ext', `Ekstensi "${e}" tidak ada di daftar yang didukung.`);
        if (ctx.phpOptionalAvailable && !ctx.phpOptionalAvailable.has(e))
          throw new AppError(
            400,
            'php_ext_missing',
            `Ekstensi php${v}-${e} tidak tersedia di repositori VM ini. Hapus dari pilihan atau aktifkan repositori PHP tambahan.`,
          );
      }
      const pkgs = phpPackages(v, extras);
      return {
        steps: [
          aptUpdate(),
          aptInstall(`Pasang PHP ${v} dan ekstensi`, pkgs),
          enableService(`php${v}-fpm`),
        ],
        verifyPackages: [`php${v}-fpm`, `php${v}-cli`],
      };
    }

    case 'composer':
      return {
        steps: [
          {
            title: 'Periksa PHP CLI',
            argv: [
              'sh',
              '-c',
              'command -v php >/dev/null 2>&1 || { echo "PHP belum terpasang. Pasang PHP dulu." >&2; exit 1; }; command -v curl >/dev/null 2>&1 || { echo "curl belum terpasang. Pasang Alat dasar dulu." >&2; exit 1; }',
            ],
          },
          {
            title: 'Pasang Composer (installer resmi + verifikasi checksum)',
            argv: ['sh', '-s'],
            stdin: COMPOSER_SCRIPT,
            timeoutMs: 5 * 60_000,
          },
        ],
        verifyPackages: [],
      };

    case 'php-repo': {
      // Cara resmi deb.sury.org (packages.sury.org/php/README.txt), sama untuk Debian dan Ubuntu. PPA
      // ppa:ondrej/php tidak dipakai lagi: sudah dibekukan dan tidak berisi paket untuk Ubuntu 26.04.
      if (!/^[a-z]+$/.test(os.codename))
        throw new AppError(
          400,
          'codename',
          'Codename rilis OS VM tidak terdeteksi, jadi repositori PHP tidak bisa ditambahkan otomatis.',
        );
      // Di folder milik root, bukan /tmp, agar isinya tidak bisa ditukar pengguna lain sebelum dipasang.
      const deb = '/var/cache/debsuryorg-archive-keyring.deb';
      return {
        steps: [
          {
            title: 'Lepas sumber PHP lama (bila ada)',
            argv: ['sh', '-c', REMOVE_OLD_PHP_SOURCES],
            hideCommand: true,
          },
          aptUpdate(),
          aptInstall('Pasang prasyarat', ['ca-certificates', 'curl']),
          {
            title: 'Unduh paket keyring repositori',
            argv: [
              'curl',
              '-fsSL',
              '-o',
              deb,
              'https://packages.sury.org/debsuryorg-archive-keyring.deb',
            ],
            timeoutMs: 120_000,
          },
          { title: 'Pasang keyring', argv: ['dpkg', '-i', deb] },
          { title: 'Periksa keyring terpasang', argv: ['test', '-f', PHP_KEYRING] },
          {
            title: 'Aktifkan repositori dan periksa versi PHP',
            argv: ['sh', '-c', PHP_REPO_SCRIPT],
            stdin: `Types: deb\nURIs: https://packages.sury.org/php/\nSuites: ${os.codename}\nComponents: main\nSigned-By: ${PHP_KEYRING}\n`,
            env: APT_ENV,
            timeoutMs: APT_TIMEOUT,
            hideCommand: true,
          },
        ],
        verifyPackages: [],
      };
    }
  }
}

export interface RunLog {
  (text: string): void;
}

/** Ulangi pemeriksaan sampai terpenuhi; tiap kegagalan menghentikan job menunggu pengguna (Lanjutkan/Batalkan). */
async function passGate(
  ssh: SshClient,
  opts: Pick<ExecOptions, 'sudo'>,
  gate: Gate,
  log: RunLog,
  ctl?: JobControl,
): Promise<void> {
  for (;;) {
    log(`\n[Periksa] ${gate.title}\n`);
    const r = await execRemote(ssh, gate.argv, {
      ...opts,
      env: gate.env,
      timeoutMs: gate.timeoutMs ?? 60_000,
    });
    if (r.code === 0) {
      log(`${r.stdout.trim()}\nPemeriksaan lolos.\n`);
      return;
    }
    const detail = `${r.stdout}${r.stderr}`.trim().slice(0, 800);
    log(`${detail}\n`);
    if (!ctl) {
      throw new AppError(422, 'gate_failed', gate.message(detail));
    }
    const outcome = await ctl.waitForUser(gate.message(detail));
    if (outcome === 'cancel') throw new AppError(409, 'job_cancelled', gate.cancelMessage);
    log('\nMelanjutkan: memeriksa ulang...\n');
  }
}

export async function runSteps(
  ssh: SshClient,
  opts: Pick<ExecOptions, 'sudo'>,
  steps: Step[],
  log: RunLog,
  ctl?: JobControl,
): Promise<void> {
  for (const [i, st] of steps.entries()) {
    if (st.gate) await passGate(ssh, opts, st.gate, log, ctl);
    log(
      `\n[${i + 1}/${steps.length}] ${st.title}\n${st.hideCommand ? '' : `$ ${st.argv.join(' ')}\n`}`,
    );
    let output = '';
    const receive = (c: Buffer) => {
      const text = c.toString('utf8');
      if (st.judge && output.length < JUDGE_OUTPUT_LIMIT) output += text;
      log(text);
    };
    const r = await execRemote(ssh, st.argv, {
      ...opts,
      env: st.env,
      stdin: st.stdin,
      timeoutMs: st.timeoutMs ?? 120_000,
      onStdout: receive,
      onStderr: receive,
    });
    if (r.code !== 0) {
      const verdict = st.judge?.(r.code, output) ?? null;
      if (verdict && 'warn' in verdict) {
        log(`\n[peringatan] ${verdict.warn}\n`);
        continue;
      }
      if (st.tolerateFail) {
        st.onFail?.();
        log(
          `[peringatan] langkah ini gagal (kode ${r.code}) tetapi proses dilanjutkan. ${st.failNote ?? 'Periksa layanan secara manual bila perlu.'}\n`,
        );
        continue;
      }
      throw new AppError(
        422,
        'step_failed',
        verdict?.fail ??
          `Langkah "${st.title}" gagal (kode ${r.code}). Lihat log di atas untuk penyebabnya.`,
      );
    }
  }
}
