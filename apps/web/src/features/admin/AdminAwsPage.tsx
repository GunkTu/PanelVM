import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CloudUpload, Copy } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Input,
  PageHeader,
  Skeleton,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import { formatBytes, formatTime } from '../../lib/format';
import type { AwsTarget } from '../awscopy/awsCopyApi';

interface AwsStatus {
  ok: boolean;
  status: {
    /** Domain yang sedang dilayani AWS (dialihkan ke sana). Kosong = semua pengunjung masih ke CT. */
    activeDomains: string[];
    diskFree: number | null;
    phpVersions: string[];
    dbEngine: string | null;
    sites: number;
  };
}

/**
 * Pengaturan koneksi panel ke server cadangan AWS (lewat Tailscale). Kunci SSH dibuat dan disimpan terenkripsi di
 * server panel; hanya public key yang pernah ditampilkan. Host key harus disetujui admin sebelum koneksi dipakai.
 */
export function AdminAwsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading, error } = useQuery({
    queryKey: ['aws-target'],
    queryFn: () => api<AwsTarget>('/api/admin/aws'),
  });
  const [host, setHost] = useState<string | null>(null);
  const [port, setPort] = useState<string | null>(null);
  const [user, setUser] = useState<string | null>(null);
  const [scanned, setScanned] = useState<{ fingerprint: string; approved: boolean } | null>(null);
  const [status, setStatus] = useState<AwsStatus['status'] | null>(null);
  const [confirm, setConfirm] = useState<'key' | 'delete' | null>(null);

  const hostV = host ?? data?.host ?? '';
  const portV = port ?? String(data?.port ?? 22);
  const userV = user ?? data?.username ?? 'ubuntu';
  const refresh = () => qc.invalidateQueries({ queryKey: ['aws-target'] });
  const onErr = (e: Error) => toast.show('error', e.message);

  const save = useMutation({
    mutationFn: () =>
      api<AwsTarget>('/api/admin/aws', {
        method: 'PUT',
        body: { host: hostV.trim(), port: Number(portV), username: userV.trim() },
      }),
    onSuccess: async () => {
      setHost(null);
      setPort(null);
      setUser(null);
      setScanned(null);
      setStatus(null);
      await refresh();
      toast.show(
        'success',
        'Pengaturan disimpan. Langkah berikutnya: pasang public key dan setujui host key.',
      );
    },
    onError: onErr,
  });
  const regen = useMutation({
    mutationFn: () => api<AwsTarget>('/api/admin/aws/regenerate-key', { method: 'POST', body: {} }),
    onSuccess: async () => {
      setConfirm(null);
      await refresh();
      toast.show(
        'warning',
        'Kunci baru dibuat. Pasang public key yang baru di server AWS dan hapus yang lama.',
      );
    },
    onError: (e: Error) => {
      setConfirm(null);
      onErr(e);
    },
  });
  const remove = useMutation({
    mutationFn: () => api('/api/admin/aws', { method: 'DELETE' }),
    onSuccess: async () => {
      setConfirm(null);
      setScanned(null);
      setStatus(null);
      await refresh();
      toast.show('success', 'Koneksi AWS dihapus dari panel.');
    },
    onError: (e: Error) => {
      setConfirm(null);
      onErr(e);
    },
  });
  const scan = useMutation({
    mutationFn: () =>
      api<{ fingerprint: string; approved: boolean }>('/api/admin/aws/scan', {
        method: 'POST',
        body: {},
      }),
    onSuccess: setScanned,
    onError: onErr,
  });
  const approve = useMutation({
    mutationFn: (fingerprint: string) =>
      api<AwsTarget>('/api/admin/aws/approve', { method: 'POST', body: { fingerprint } }),
    onSuccess: async () => {
      setScanned(null);
      await refresh();
      toast.show('success', 'Host key server AWS disetujui.');
    },
    onError: onErr,
  });
  const test = useMutation({
    mutationFn: () => api<AwsStatus>('/api/admin/aws/test', { method: 'POST', body: {} }),
    onSuccess: async (r) => {
      setStatus(r.status);
      await refresh();
      toast.show('success', 'Koneksi ke server AWS berhasil.');
    },
    onError: onErr,
  });

  const copy = (t: string) =>
    void navigator.clipboard?.writeText(t).then(() => toast.show('info', 'Disalin.'));
  const configured = !!data?.configured;
  const dirty = host !== null || port !== null || user !== null;

  return (
    <div>
      <PageHeader
        icon={<CloudUpload className="h-5 w-5" />}
        title="Server AWS (cadangan)"
        description="Koneksi panel ke server cadangan AWS lewat Tailscale, dipakai tombol Salin ke AWS di menu Website. Panel hanya mengirim salinan situs; pengalihan DNS dilakukan dari panel AWS."
        actions={
          configured ? (
            <Badge tone={data?.hostKeyApproved ? 'success' : 'warning'} dot>
              {data?.hostKeyApproved ? 'Siap dipakai' : 'Menunggu persetujuan host key'}
            </Badge>
          ) : (
            <Badge tone="neutral">Belum diatur</Badge>
          )
        }
      />

      {isLoading && <Skeleton className="h-40" />}
      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
          {error.message}
        </p>
      )}

      {data && (
        <div className="space-y-4">
          <Card>
            <h2 className="text-base font-semibold text-ink">1. Alamat server AWS</h2>
            <p className="mt-1 text-sm text-slate-600">
              Isi IP Tailscale server AWS (mis. 100.x.y.z). VM panel dan server AWS harus ada di
              tailnet yang sama.
            </p>
            <div className="mt-3 grid max-w-2xl gap-3 sm:grid-cols-[1fr_7rem_10rem]">
              <Input
                label="Alamat (IP Tailscale)"
                value={hostV}
                onChange={(e) => setHost(e.target.value)}
                placeholder="100.64.0.10"
                autoComplete="off"
              />
              <Input
                label="Port SSH"
                inputMode="numeric"
                value={portV}
                onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
              />
              <Input label="User SSH" value={userV} onChange={(e) => setUser(e.target.value)} />
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                loading={save.isPending}
                disabled={!hostV.trim() || (configured && !dirty)}
                onClick={() => save.mutate()}
              >
                {configured ? 'Simpan perubahan' : 'Simpan dan buat kunci'}
              </Button>
              {configured && (
                <Button variant="ghost" onClick={() => setConfirm('delete')}>
                  Hapus koneksi
                </Button>
              )}
            </div>
            {configured && dirty && (data.host !== hostV.trim() || data.port !== Number(portV)) && (
              <p className="mt-2 text-sm text-amber-800">
                Mengganti alamat atau port mencabut persetujuan host key; Anda perlu menyetujuinya
                lagi.
              </p>
            )}
          </Card>

          {configured && (
            <>
              <Card>
                <h2 className="text-base font-semibold text-ink">2. Public key panel</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Tempel baris ini di{' '}
                  <strong>panel AWS &gt; Pengaturan &gt; Salin dari panel rumah</strong>. Panel AWS
                  memasangnya dengan <code>restrict,command=&quot;...&quot;</code> sehingga kunci
                  ini hanya bisa menjalankan perintah penerima salinan. Kunci privat tidak pernah
                  keluar dari server panel.
                </p>
                <pre className="palette-light mt-3 overflow-x-auto rounded-xl bg-slate-900 p-3 text-xs break-all whitespace-pre-wrap text-slate-100 select-all">
                  {data.publicKey}
                </pre>
                <div className="mt-2 flex gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Copy className="h-4 w-4" />}
                    onClick={() => copy(data.publicKey ?? '')}
                  >
                    Salin
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirm('key')}>
                    Buat kunci baru
                  </Button>
                </div>
              </Card>

              <Card>
                <h2 className="text-base font-semibold text-ink">3. Host key server AWS</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Pindai host key, lalu cocokkan fingerprint-nya dengan yang ada di server AWS
                  (jalankan <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> di sana).
                  Koneksi ditolak bila host key belum disetujui atau berubah.
                </p>
                <p className="mt-2 text-sm">
                  Disetujui:{' '}
                  {data.hostKeyFingerprint ? (
                    <code className="break-all">{data.hostKeyFingerprint}</code>
                  ) : (
                    <span className="text-slate-500">belum</span>
                  )}
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    loading={scan.isPending}
                    onClick={() => scan.mutate()}
                  >
                    Pindai host key
                  </Button>
                  {scanned && (
                    <>
                      <code className="text-sm break-all">{scanned.fingerprint}</code>
                      {scanned.approved ? (
                        <Badge tone="success">Sudah disetujui</Badge>
                      ) : (
                        <Button
                          loading={approve.isPending}
                          onClick={() => approve.mutate(scanned.fingerprint)}
                        >
                          Fingerprint cocok, setujui
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </Card>

              <Card>
                <h2 className="text-base font-semibold text-ink">4. Tes koneksi</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Memanggil perintah <code>status</code> di penerima AWS.
                  {data.lastOkAt ? ` Terakhir berhasil: ${formatTime(data.lastOkAt)}.` : ''}
                </p>
                <div className="mt-3">
                  <Button
                    loading={test.isPending}
                    disabled={!data.hostKeyApproved}
                    onClick={() => test.mutate()}
                  >
                    Tes koneksi
                  </Button>
                </div>
                {status && (
                  <dl className="mt-3 grid max-w-md grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl bg-slate-50 p-3 text-sm">
                    <dt className="text-slate-500">Domain aktif di AWS</dt>
                    <dd>
                      {status.activeDomains.length === 0 ? (
                        <Badge tone="success">Tidak ada</Badge>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {status.activeDomains.map((d) => (
                            <Badge key={d} tone="warning">
                              {d}
                            </Badge>
                          ))}
                        </span>
                      )}
                    </dd>
                    <dt className="text-slate-500">Sisa disk</dt>
                    <dd>{status.diskFree !== null ? formatBytes(status.diskFree) : '-'}</dd>
                    <dt className="text-slate-500">PHP</dt>
                    <dd>{status.phpVersions.join(', ') || '-'}</dd>
                    <dt className="text-slate-500">Database</dt>
                    <dd>{status.dbEngine ?? '-'}</dd>
                    <dt className="text-slate-500">Situs di AWS</dt>
                    <dd>{status.sites}</dd>
                  </dl>
                )}
              </Card>
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirm === 'key'}
        title="Buat kunci SSH baru?"
        message="Kunci lama langsung tidak berlaku di panel. Anda harus memasang public key yang baru di server AWS (dan menghapus yang lama) sebelum salinan berikutnya bisa dijalankan."
        confirmLabel="Buat kunci baru"
        loading={regen.isPending}
        onConfirm={() => regen.mutate()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        title="Hapus koneksi ke AWS?"
        message="Panel melupakan alamat, kunci, dan host key server AWS. Server AWS dan salinan di dalamnya tidak berubah. Anda perlu mengatur ulang bila ingin memakainya lagi."
        confirmLabel="Hapus koneksi"
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
