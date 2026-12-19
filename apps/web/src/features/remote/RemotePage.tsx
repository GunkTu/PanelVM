import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, ExternalLink, KeyRound, Network, Power, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  ButtonAnchor,
  Card,
  ConfirmDialog,
  Input,
  JobLog,
  PageHeader,
  Skeleton,
  useToast,
  type BadgeTone,
} from '../../components';
import { api } from '../../lib/api';
import type { Job } from '../../lib/types';
import { useMe } from '../auth/AuthContext';
import { useVmId } from '../layout/useVmId';

interface Status {
  installed: boolean;
  state:
    'not_installed' | 'running' | 'needs_login' | 'stopped' | 'starting' | 'daemon_off' | 'unknown';
  ips: string[];
  hostname: string | null;
  tailnet: string | null;
  authUrl: string | null;
  sshUser: string;
  tun?: boolean;
  reason?: string | null;
}

interface Power {
  available: boolean;
  kind: 'qemu' | 'lxc' | null;
  /** Hanya untuk admin. */
  node?: string;
  vmid?: number;
}

const STATE: Record<Status['state'], { label: string; tone: BadgeTone }> = {
  not_installed: { label: 'Belum terpasang', tone: 'neutral' },
  running: { label: 'Tersambung', tone: 'success' },
  needs_login: { label: 'Menunggu login', tone: 'warning' },
  stopped: { label: 'Diputus', tone: 'neutral' },
  starting: { label: 'Memulai', tone: 'info' },
  daemon_off: { label: 'Layanan mati', tone: 'error' },
  unknown: { label: 'Tidak diketahui', tone: 'neutral' },
};

const STEPS = [
  'Pasang Tailscale di VM ini (tombol di bawah).',
  'Klik Hubungkan, lalu buka tautan login dan masuk dengan akun Tailscale Anda sendiri (gratis).',
  'Pasang Tailscale di laptop atau HP Anda dan masuk dengan akun yang sama.',
  'Dari perangkat Anda, akses VM lewat alamat IP Tailscale-nya (mis. SSH).',
];

/**
 * Akses remote langsung ke VM lewat Tailscale. VM bergabung ke jaringan Tailscale milik akun yang login (akun pemilik
 * VM sendiri), jadi tidak terhubung ke server lain milik admin.
 */
export function RemotePage() {
  const vmId = useVmId();
  const toast = useToast();
  const qc = useQueryClient();
  const base = `/api/vms/${vmId}`;
  const [hostname, setHostname] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'logout' | 'tun' | null>(null);
  const isAdmin = useMe().user.role === 'admin';

  const status = useQuery({
    queryKey: ['tailscale', vmId],
    retry: false,
    // Saat menunggu login, cek tiap 3 detik agar tampilan berubah sendiri begitu pengguna selesai login.
    refetchInterval: (q) => (q.state.data?.state === 'needs_login' ? 3000 : 30_000),
    queryFn: () => api<Status>(`${base}/tailscale`),
  });
  // Tombol "Aktifkan TUN" hanya relevan untuk admin pada CT (LXC) yang tertaut ke Proxmox.
  const power = useQuery({
    queryKey: ['vm-power', vmId],
    retry: false,
    staleTime: 30_000,
    enabled: isAdmin,
    queryFn: () => api<Power & { status: string | null }>(`${base}/power`),
  });
  const set = (s: Status) => qc.setQueryData(['tailscale', vmId], s);
  const onErr = (e: Error) => toast.show('error', e.message);

  const install = useMutation({
    mutationFn: () =>
      api<Job>(`${base}/software/install`, { method: 'POST', body: { item: 'tailscale' } }),
    onSuccess: (j) => setJobId(j.id),
    onError: onErr,
  });
  const connect = useMutation({
    mutationFn: () =>
      api<Status>(`${base}/tailscale/connect`, {
        method: 'POST',
        body: hostname.trim() ? { hostname: hostname.trim() } : {},
      }),
    onSuccess: (s) => {
      set(s);
      if (s.state === 'needs_login')
        toast.show('info', 'Buka tautan login di bawah dan masuk dengan akun Tailscale Anda.');
      else if (s.state === 'running') toast.show('success', 'VM tersambung ke Tailscale.');
      else
        toast.show(
          'warning',
          'Perintah sudah dijalankan tetapi VM belum tersambung. Klik Hubungkan sekali lagi atau periksa status di halaman ini.',
        );
    },
    onError: onErr,
  });
  const enableTun = useMutation({
    mutationFn: () => api(`${base}/power/enable-tun`, { method: 'POST', body: { restart: true } }),
    onSuccess: () => {
      setConfirm(null);
      toast.show(
        'success',
        'TUN diaktifkan dan CT direstart. Tunggu sekitar 1 menit sampai CT menyala, lalu klik Hubungkan.',
      );
    },
    onError: (e: Error) => {
      setConfirm(null);
      toast.show('error', e.message);
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api<Status>(`${base}/tailscale/disconnect`, { method: 'POST', body: {} }),
    onSuccess: (s) => {
      set(s);
      toast.show(
        'success',
        'Tailscale diputus. VM tidak bisa diakses lewat IP Tailscale sampai disambungkan lagi.',
      );
    },
    onError: onErr,
  });
  const logout = useMutation({
    mutationFn: () => api<Status>(`${base}/tailscale/logout`, { method: 'POST', body: {} }),
    onSuccess: (s) => {
      set(s);
      setConfirm(null);
      toast.show('success', 'VM dikeluarkan dari akun Tailscale.');
    },
    onError: (e: Error) => {
      setConfirm(null);
      toast.show('error', e.message);
    },
  });

  const s = status.data;
  // Status TUN yang terbaca menentukan tampilnya menu Akses Remote untuk client; segarkan data VM bila berubah.
  const tunSeen = s?.tun;
  useEffect(() => {
    if (tunSeen !== undefined) void qc.invalidateQueries({ queryKey: ['vm', vmId] });
  }, [tunSeen, qc, vmId]);
  const copy = (t: string) =>
    void navigator.clipboard?.writeText(t).then(() => toast.show('info', 'Disalin.'));
  const ip4 = s?.ips.find((ip) => ip.includes('.'));

  return (
    <div>
      <PageHeader
        icon={<Network className="h-5 w-5" />}
        title="Akses Remote"
        description="Hubungkan VM ini ke VPN Tailscale supaya bisa diakses langsung lewat alamat IP dari mana saja, tanpa membuka port ke internet."
        actions={
          s && (
            <Badge tone={STATE[s.state].tone} dot>
              {STATE[s.state].label}
            </Badge>
          )
        }
      />

      {status.isLoading && <Skeleton className="h-40 rounded-(--radius-card)" />}
      {status.error && (
        <p
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          {status.error.message}
        </p>
      )}

      {s && (
        <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
          <Card>
            {s.state === 'not_installed' && (
              <>
                <h2 className="text-lg font-semibold text-navy">Pasang Tailscale</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Tailscale dipasang dari repositori resmi. Butuh <code>curl</code> (menu Aplikasi,
                  Alat dasar). Untuk CT (container): CT buatan panel sudah mengaktifkan TUN (Proxmox
                  8.1+), CT lama harus diaktifkan manual (docs/PROXMOX.md); di VM biasa langsung
                  jalan.
                </p>
                <Button
                  className="mt-4"
                  loading={install.isPending}
                  onClick={() => install.mutate()}
                >
                  Pasang Tailscale
                </Button>
                {jobId && (
                  <div className="mt-4">
                    <JobLog vmId={vmId} jobId={jobId} onDone={() => void status.refetch()} />
                  </div>
                )}
              </>
            )}

            {s.state !== 'not_installed' && (
              <>
                {s.state === 'running' && (
                  <>
                    <h2 className="text-lg font-semibold text-navy">VM tersambung ke Tailscale</h2>
                    <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                      <div>
                        <dt className="text-slate-500">Alamat IP Tailscale</dt>
                        <dd className="mt-0.5 flex flex-wrap items-center gap-2">
                          {s.ips.map((ip) => (
                            <button
                              key={ip}
                              type="button"
                              onClick={() => copy(ip)}
                              title="Salin"
                              className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 font-mono text-xs hover:bg-slate-200"
                            >
                              {ip}
                              <Copy aria-hidden="true" className="h-3 w-3 text-slate-400" />
                            </button>
                          ))}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Nama perangkat</dt>
                        <dd className="mt-0.5 font-medium">{s.hostname ?? '-'}</dd>
                      </div>
                      {s.tailnet && (
                        <div>
                          <dt className="text-slate-500">Akun / jaringan</dt>
                          <dd className="mt-0.5 font-medium break-all">{s.tailnet}</dd>
                        </div>
                      )}
                    </dl>
                    {ip4 && (
                      <div className="mt-4 rounded-xl bg-slate-900 p-3 text-xs text-slate-100">
                        <p className="mb-1 text-slate-400">
                          Dari laptop yang tersambung ke Tailscale yang sama:
                        </p>
                        <code className="break-all select-all">
                          ssh {s.sshUser}@{ip4}
                        </code>
                      </div>
                    )}
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        icon={<Power className="h-4 w-4" />}
                        loading={disconnect.isPending}
                        onClick={() => disconnect.mutate()}
                      >
                        Putuskan
                      </Button>
                      <Button
                        variant="ghost"
                        className="!text-error"
                        onClick={() => setConfirm('logout')}
                      >
                        Keluar dari akun
                      </Button>
                    </div>
                  </>
                )}

                {s.state === 'needs_login' && (
                  <>
                    <h2 className="text-lg font-semibold text-navy">Selesaikan login Tailscale</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Buka tautan ini di browser dan masuk dengan akun Tailscale Anda. Halaman ini
                      berubah sendiri begitu login selesai.
                    </p>
                    {s.authUrl ? (
                      <ButtonAnchor
                        className="mt-4"
                        href={s.authUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink aria-hidden="true" className="mr-1.5 h-4 w-4" />
                        Buka tautan login
                      </ButtonAnchor>
                    ) : (
                      <p className="mt-3 text-sm text-slate-600">
                        Tautan login belum tersedia. Klik Hubungkan untuk membuatnya.
                      </p>
                    )}
                  </>
                )}

                {['stopped', 'daemon_off', 'starting', 'unknown'].includes(s.state) && (
                  <>
                    <h2 className="text-lg font-semibold text-navy">
                      {s.state === 'daemon_off'
                        ? 'Layanan Tailscale belum berjalan'
                        : 'Hubungkan ke Tailscale'}
                    </h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Klik Hubungkan. Anda diminta login dengan akun Tailscale; kunci atau token
                      tidak pernah lewat panel.
                    </p>
                    {s.state === 'daemon_off' && (
                      <div
                        role="alert"
                        className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950"
                      >
                        {s.tun === false ? (
                          !isAdmin ? (
                            <>
                              <p className="font-medium">Akses Remote belum siap untuk VM ini.</p>
                              <p className="mt-1">
                                Perangkat TUN belum diaktifkan oleh admin. Hubungi admin dan minta
                                TUN diaktifkan untuk VM ini; setelah itu Akses Remote bisa dipakai.
                              </p>
                            </>
                          ) : (
                            <>
                              <p className="font-medium">Perangkat TUN belum aktif di CT ini.</p>
                              <p className="mt-1">
                                Tailscale butuh <code>/dev/net/tun</code>. Proxmox hanya mengizinkan{' '}
                                <code>root@pam</code> (bukan token API panel) mengatur perangkat CT,
                                jadi langkah ini dijalankan sekali di <b>Shell node Proxmox</b>
                                {power.data?.node ? (
                                  <>
                                    {' '}
                                    (<code>{power.data.node}</code>)
                                  </>
                                ) : null}
                                , bukan di dalam CT:
                              </p>
                              {power.data?.vmid ? (
                                <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100 select-all">
                                  {`pct set ${power.data.vmid} --dev0 /dev/net/tun,mode=0666 && pct reboot ${power.data.vmid}`}
                                </pre>
                              ) : (
                                <p className="mt-2">
                                  CT ini tidak tertaut ke Proxmox lewat panel, jadi nomornya tidak
                                  diketahui. Cari nomor CT di Proxmox (angka di samping nama CT)
                                  lalu jalankan{' '}
                                  <code>
                                    pct set NOMOR --dev0 /dev/net/tun,mode=0666 &amp;&amp; pct
                                    reboot NOMOR
                                  </code>
                                  .
                                </p>
                              )}
                              <p className="mt-2">
                                Setelah CT menyala lagi, buka ulang halaman ini. Menu Akses Remote
                                otomatis tampil untuk client begitu TUN terdeteksi.
                              </p>
                              {power.data?.kind === 'lxc' && (
                                <div className="mt-3">
                                  <p>
                                    Kalau token Anda kebetulan diizinkan, panel bisa mencoba
                                    mengaktifkannya sendiri:
                                  </p>
                                  <Button
                                    className="mt-2"
                                    variant="ghost"
                                    loading={enableTun.isPending}
                                    onClick={() => setConfirm('tun')}
                                  >
                                    Coba aktifkan lewat panel dan restart CT
                                  </Button>
                                </div>
                              )}
                            </>
                          )
                        ) : (
                          <>
                            <p className="font-medium">
                              Layanan tailscaled belum jalan, padahal TUN sudah ada.
                            </p>
                            <p className="mt-1">
                              Klik Hubungkan agar panel mencoba menyalakannya. Bila gagal, pesan
                              penyebabnya akan tampil. Anda juga bisa mengecek lewat Terminal:{' '}
                              <code>systemctl status tailscaled</code>.
                            </p>
                          </>
                        )}
                        {s.reason && (
                          <pre className="mt-2 overflow-x-auto rounded-lg bg-white/70 p-2 text-xs whitespace-pre-wrap">
                            {s.reason}
                          </pre>
                        )}
                      </div>
                    )}
                  </>
                )}

                {s.state !== 'running' && (
                  <div className="mt-4 flex flex-wrap items-end gap-3">
                    <div className="w-64 max-w-full">
                      <Input
                        label="Nama perangkat (opsional)"
                        hint="Dipakai sebagai nama VM di Tailscale."
                        value={hostname}
                        onChange={(e) => setHostname(e.target.value.toLowerCase())}
                        placeholder="otomatis dari nama VM"
                      />
                    </div>
                    <Button loading={connect.isPending} onClick={() => connect.mutate()}>
                      {s.state === 'needs_login' ? 'Buat tautan baru' : 'Hubungkan'}
                    </Button>
                    {s.state === 'needs_login' && (
                      <Button
                        variant="ghost"
                        loading={logout.isPending}
                        onClick={() => logout.mutate()}
                      >
                        Batalkan
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </Card>

          <div className="flex flex-col gap-4">
            <Card>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-navy">
                <KeyRound aria-hidden="true" className="h-4 w-4" /> Cara memakai
              </h2>
              <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-slate-700">
                {STEPS.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ol>
            </Card>
            <Card>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-navy">
                <ShieldCheck aria-hidden="true" className="h-4 w-4" /> Terisolasi ke VM ini
              </h2>
              <p className="mt-2 text-sm text-slate-700">
                VM bergabung ke jaringan Tailscale milik akun yang Anda pakai login, bukan jaringan
                admin. Subnet route dan DNS Tailscale dimatikan, jadi akses lewat VPN hanya mengarah
                ke VM ini dan tidak membuka jalan ke server lain.
              </p>
            </Card>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirm === 'tun'}
        title="Coba aktifkan TUN dan restart CT?"
        message="Panel menambahkan perangkat /dev/net/tun ke konfigurasi CT ini di Proxmox, lalu me-restart CT. Terminal dan layanan di dalam CT terputus sekitar 1 menit. Tidak ada data yang dihapus."
        confirmLabel="Aktifkan dan restart"
        loading={enableTun.isPending}
        onConfirm={() => enableTun.mutate()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'logout'}
        title="Keluar dari akun Tailscale?"
        message="VM dilepas dari akun Tailscale dan tidak bisa diakses lewat IP Tailscale lagi. Untuk menyambungkan kembali, Anda perlu login ulang. Akses lewat panel tidak terpengaruh."
        confirmLabel="Keluar"
        loading={logout.isPending}
        onConfirm={() => logout.mutate()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
