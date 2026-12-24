import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cloud, ExternalLink, Power } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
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
import { useVmId } from '../layout/useVmId';

interface Status {
  installed: boolean;
  version: string | null;
  configured: boolean;
  state: 'not_installed' | 'not_configured' | 'running' | 'stopped' | 'failing';
  log: string | null;
}

const STATE: Record<Status['state'], { label: string; tone: BadgeTone }> = {
  not_installed: { label: 'Belum terpasang', tone: 'neutral' },
  not_configured: { label: 'Belum disambungkan', tone: 'warning' },
  running: { label: 'Tersambung', tone: 'success' },
  stopped: { label: 'Berhenti', tone: 'neutral' },
  failing: { label: 'Gagal berjalan', tone: 'error' },
};

const STEPS: { title: string; body: string }[] = [
  {
    title: 'Siapkan akun dan domain di Cloudflare',
    body: 'Buat akun Cloudflare (gratis) dan tambahkan domain Anda ke Cloudflare, lalu arahkan nameserver domain ke Cloudflare sesuai petunjuk di sana. Tunnel hanya bisa dipakai untuk domain yang DNS-nya dikelola Cloudflare.',
  },
  {
    title: 'Pasang cloudflared di VM ini',
    body: 'Klik "Pasang cloudflared" di bawah. Panel memasangnya dari repositori resmi Cloudflare.',
  },
  {
    title: 'Buat tunnel di dashboard Cloudflare',
    body: 'Buka one.dash.cloudflare.com, pilih Networks, Tunnels, Create a tunnel, pilih Cloudflared, beri nama. Di halaman "Install and run connectors" Anda hanya perlu menyalin TOKEN: string panjang berawalan eyJ (boleh juga seluruh perintah yang ditampilkan). Jangan jalankan perintahnya sendiri; panel yang menjalankannya.',
  },
  {
    title: 'Tempel token di panel',
    body: 'Tempel token pada kolom di bawah lalu klik Hubungkan. Panel menyimpannya aman di VM (izin hanya root) dan menyalakan layanan agar tunnel hidup lagi otomatis setelah VM restart.',
  },
  {
    title: 'Arahkan domain ke situs',
    body: 'Kembali ke dashboard Cloudflare, buka tab Public Hostname pada tunnel, klik Add a public hostname. Isi domain Anda, lalu Service: HTTP dengan URL localhost:80 (situs di menu Website) atau localhost:PORT (aplikasi Node/Python). Domain yang sama harus sudah dibuat di menu Website agar Nginx tahu situsnya.',
  },
  {
    title: 'Cek hasilnya',
    body: 'Status di halaman ini harus "Tersambung". Buka domain Anda di browser; HTTPS sudah disediakan Cloudflare. Tidak ada port atau IP publik yang perlu dibuka.',
  },
];

/**
 * Cloudflare Tunnel: bawa situs di VM online lewat Cloudflare tanpa membuka port atau IP publik.
 * Token tunnel hanya dikirim sekali ke VM dan tidak pernah ditampilkan kembali.
 */
export function TunnelPage() {
  const vmId = useVmId();
  const toast = useToast();
  const qc = useQueryClient();
  const base = `/api/vms/${vmId}`;
  const [token, setToken] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const status = useQuery({
    queryKey: ['cloudflared', vmId],
    retry: false,
    refetchInterval: 30_000,
    queryFn: () => api<Status>(`${base}/cloudflared`),
  });
  const set = (s: Status) => qc.setQueryData(['cloudflared', vmId], s);
  const onErr = (e: Error) => toast.show('error', e.message);

  const install = useMutation({
    mutationFn: () =>
      api<Job>(`${base}/software/install`, { method: 'POST', body: { item: 'cloudflared' } }),
    onSuccess: (j) => setJobId(j.id),
    onError: onErr,
  });
  const connect = useMutation({
    mutationFn: () =>
      api<Status>(`${base}/cloudflared/connect`, { method: 'POST', body: { token } }),
    onSuccess: (s) => {
      set(s);
      setToken('');
      if (s.state === 'running')
        toast.show(
          'success',
          'Tunnel tersambung. Sekarang tambahkan Public Hostname di dashboard Cloudflare (langkah 5).',
        );
      else
        toast.show(
          'error',
          'Layanan sudah dibuat tetapi tunnel belum berjalan. Lihat log di bawah: biasanya token salah/kedaluwarsa atau VM tidak bisa menjangkau internet. Ambil token baru dari dashboard Cloudflare lalu coba lagi.',
        );
    },
    onError: onErr,
  });
  const disconnect = useMutation({
    mutationFn: () => api<Status>(`${base}/cloudflared/disconnect`, { method: 'POST', body: {} }),
    onSuccess: (s) => {
      set(s);
      setConfirm(false);
      toast.show(
        'success',
        'Tunnel dimatikan dan token dihapus dari VM. Situs tidak bisa dibuka lewat Cloudflare sampai disambungkan lagi.',
      );
    },
    onError: (e: Error) => {
      setConfirm(false);
      toast.show('error', e.message);
    },
  });

  const s = status.data;
  return (
    <div>
      <PageHeader
        icon={<Cloud className="h-5 w-5" />}
        title="Cloudflare Tunnel"
        description="Onlinekan situs di VM ini lewat Cloudflare tanpa membuka port atau IP publik. HTTPS disediakan Cloudflare."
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
                <h2 className="text-lg font-semibold text-ink">Pasang cloudflared</h2>
                <p className="mt-1 text-sm text-slate-600">
                  cloudflared adalah program resmi Cloudflare yang menghubungkan VM ke Cloudflare.
                  Butuh <code>curl</code> (menu Aplikasi, Alat dasar).
                </p>
                <Button
                  className="mt-4"
                  loading={install.isPending}
                  onClick={() => install.mutate()}
                >
                  Pasang cloudflared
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
                <h2 className="text-lg font-semibold text-ink">
                  {s.state === 'running'
                    ? 'Tunnel tersambung ke Cloudflare'
                    : s.configured
                      ? 'Tunnel belum berjalan'
                      : 'Sambungkan tunnel'}
                </h2>
                {s.version && <p className="mt-1 text-xs text-slate-500">{s.version}</p>}

                {s.state === 'running' && (
                  <p className="mt-2 text-sm text-slate-700">
                    Langkah berikutnya ada di dashboard Cloudflare: tab Public Hostname pada tunnel
                    Anda, arahkan domain ke <code>http://localhost:80</code> (atau port aplikasi).
                  </p>
                )}
                {(s.state === 'failing' || s.state === 'stopped') && (
                  <p
                    role="alert"
                    className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950"
                  >
                    Layanan tunnel tidak berjalan. Penyebab paling umum: token salah atau sudah
                    diganti di Cloudflare, atau VM tidak bisa menjangkau internet. Ambil token baru
                    dari dashboard Cloudflare lalu tempel di bawah. Log terakhir ada di bawah.
                  </p>
                )}
                {s.log && (
                  <pre className="palette-light mt-3 max-h-48 overflow-auto rounded-lg bg-slate-900 p-3 text-xs whitespace-pre-wrap text-slate-100">
                    {s.log}
                  </pre>
                )}

                <form
                  className="mt-4 flex flex-wrap items-end gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    connect.mutate();
                  }}
                >
                  <div className="w-96 max-w-full">
                    <Input
                      label={s.configured ? 'Token baru (ganti token)' : 'Token tunnel'}
                      hint="Diawali eyJ. Dikirim sekali ke VM, tidak ditampilkan lagi."
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="eyJhIjoi..."
                    />
                  </div>
                  <Button
                    type="submit"
                    loading={connect.isPending}
                    disabled={token.trim().length < 40}
                  >
                    {s.configured ? 'Ganti token dan jalankan' : 'Hubungkan'}
                  </Button>
                  {s.configured && (
                    <Button
                      variant="ghost"
                      type="button"
                      icon={<Power className="h-4 w-4" />}
                      onClick={() => setConfirm(true)}
                    >
                      Matikan tunnel
                    </Button>
                  )}
                </form>
              </>
            )}
          </Card>

          <Card>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Cloud aria-hidden="true" className="h-4 w-4" /> Tahapan pemasangan
            </h2>
            <ol className="mt-3 space-y-3 text-sm text-slate-700">
              {STEPS.map((st, i) => (
                <li key={st.title} className="flex gap-3">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-navy text-xs font-semibold text-white">
                    {i + 1}
                  </span>
                  <span>
                    <b className="text-ink">{st.title}.</b> {st.body}
                  </span>
                </li>
              ))}
            </ol>
            <a
              className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-ink underline"
              href="https://one.dash.cloudflare.com/"
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink aria-hidden="true" className="h-4 w-4" /> Buka dashboard Cloudflare
            </a>
            <p className="mt-3 text-xs text-slate-500">
              IP pengunjung asli tercatat di log situs lewat header X-Forwarded-For (Nginx/Apache
              yang dibuat panel sudah dikonfigurasi, termasuk untuk lalu lintas dari tunnel).
            </p>
          </Card>
        </div>
      )}

      <ConfirmDialog
        open={confirm}
        title="Matikan Cloudflare Tunnel?"
        message="Layanan tunnel dihentikan dan token dihapus dari VM. Situs tidak bisa dibuka lewat Cloudflare sampai Anda menyambungkan lagi dengan token. Data situs tidak terpengaruh."
        confirmLabel="Matikan"
        loading={disconnect.isPending}
        onConfirm={() => disconnect.mutate()}
        onCancel={() => setConfirm(false)}
      />
    </div>
  );
}
