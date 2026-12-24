import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Input, JobLog, Modal, Skeleton, useToast } from '../../components';
import { api } from '../../lib/api';
import { formatBytes } from '../../lib/format';

interface NodeOption {
  node: string;
  online: boolean;
  cpuPercent: number | null;
  memFreeBytes: number | null;
  rootStorages: { name: string; type: string; availBytes: number | null; shared: boolean }[];
  templateStorages: { name: string; availBytes: number | null }[];
  present: { storage: string; file: string; label: string; sizeBytes: number | null }[];
  available: { file: string; label: string }[];
  bridges: string[];
  error?: string;
}
interface Options {
  pool: string;
  nodes: NodeOption[];
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
const CIDR_RE = /^[0-9]{1,3}(?:[.][0-9]{1,3}){3}\/[0-9]{1,2}$/;
const IP_RE = /^[0-9]{1,3}(?:[.][0-9]{1,3}){3}$/;
const MEMORY = [256, 512, 1024, 2048, 4096, 8192];

interface Form {
  node: string;
  /** "ada|<storage>|<file>" atau "unduh|<file>" */
  tpl: string;
  tplStorage: string;
  name: string;
  cores: number;
  memoryMb: number;
  diskGb: number;
  storage: string;
  bridge: string;
  vlan: string;
  ip: string;
  gateway: string;
  dns: string;
  sshPort: string;
  nesting: boolean;
  tun: boolean;
  rootPassword: string;
  autoApprove: boolean;
}
const EMPTY: Form = {
  node: '',
  tpl: '',
  tplStorage: '',
  name: '',
  cores: 1,
  memoryMb: 1024,
  diskGb: 8,
  storage: '',
  bridge: '',
  vlan: '',
  ip: '',
  gateway: '',
  dns: '',
  sshPort: '22',
  nesting: true,
  tun: true,
  rootPassword: '',
  autoApprove: true,
};

/** Password acak 16 karakter (huruf dan angka, tanpa karakter yang mudah tertukar). */
function randomPassword(): string {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint32Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => chars[n % chars.length]).join('');
}

const tplKeys = (n: NodeOption | undefined) => [
  ...(n?.present ?? []).map((p) => ({
    key: `ada|${p.storage}|${p.file}`,
    label: `${p.label} (sudah ada)`,
  })),
  ...(n?.available ?? []).map((a) => ({
    key: `unduh|${a.file}`,
    label: `${a.label} (diunduh otomatis)`,
  })),
];

/** Lengkapi pilihan yang kosong/tidak berlaku di node terpilih. */
function withDefaults(f: Form, data: Options | undefined): Form {
  if (!data) return f;
  let next = f;
  const usable = data.nodes.filter((n) => n.online && n.rootStorages.length > 0);
  if (!data.nodes.some((n) => n.node === next.node) && usable[0])
    next = { ...next, node: usable[0].node };
  const n = data.nodes.find((x) => x.node === next.node);
  if (!n) return next;
  const tpls = tplKeys(n);
  if (!tpls.some((t) => t.key === next.tpl)) next = { ...next, tpl: tpls[0]?.key ?? '' };
  if (!n.templateStorages.some((s) => s.name === next.tplStorage))
    next = {
      ...next,
      tplStorage:
        (n.templateStorages.find((s) => s.name === 'local') ?? n.templateStorages[0])?.name ?? '',
    };
  if (!n.rootStorages.some((s) => s.name === next.storage))
    next = {
      ...next,
      storage:
        (n.rootStorages.find((s) => s.name === 'local-lvm') ?? n.rootStorages[0])?.name ?? '',
    };
  if (!n.bridges.includes(next.bridge))
    next = { ...next, bridge: n.bridges.includes('vmbr0') ? 'vmbr0' : (n.bridges[0] ?? '') };
  return next;
}

/** Wizard membuat CT (container LXC): pilih template resmi Debian/Ubuntu, spesifikasi, dan IP. Panel mengunduh template bila perlu. */
export function ProxmoxCreateCt({
  connection,
  onClose,
}: {
  connection: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const [raw, setForm] = useState<Form>(EMPTY);
  const [started, setStarted] = useState<{ vmId: string; jobId: string; name: string } | null>(
    null,
  );

  const options = useQuery({
    queryKey: ['proxmox-ct-options', connection?.id],
    enabled: !!connection,
    retry: false,
    queryFn: () => api<Options>(`/api/admin/proxmox/${connection!.id}/ct-options`),
  });
  const form = useMemo(() => withDefaults(raw, options.data), [raw, options.data]);
  const node = options.data?.nodes.find((n) => n.node === form.node);
  const tpls = tplKeys(node);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const template = (() => {
    const [kind, a, b] = form.tpl.split('|');
    if (kind === 'ada' && a && b) return { storage: a, file: b, download: false };
    if (kind === 'unduh' && a) return { storage: form.tplStorage, file: a, download: true };
    return null;
  })();

  const create = useMutation({
    mutationFn: () =>
      api<{ vmId: string; name: string; job: { id: string } }>(
        `/api/admin/proxmox/${connection!.id}/cts`,
        {
          method: 'POST',
          body: {
            node: form.node,
            template,
            name: form.name.trim(),
            cores: form.cores,
            memoryMb: form.memoryMb,
            diskGb: form.diskGb,
            storage: form.storage,
            bridge: form.bridge,
            ...(form.vlan ? { vlan: Number(form.vlan) } : {}),
            ip: form.ip.trim(),
            gateway: form.gateway.trim(),
            ...(form.dns.trim() ? { dns: form.dns.trim() } : {}),
            sshPort: Number(form.sshPort) || 22,
            nesting: form.nesting,
            enableTun: form.tun,
            autoApproveHostKey: form.autoApprove,
            ...(form.rootPassword ? { rootPassword: form.rootPassword } : {}),
          },
        },
      ),
    onSuccess: (r) => setStarted({ vmId: r.vmId, jobId: r.job.id, name: r.name }),
    onError: (e: Error) => toast.show('error', e.message),
  });

  const close = () => {
    setForm(EMPTY);
    setStarted(null);
    onClose();
  };

  const pwOk = form.rootPassword === '' || /^[\x21-\x7E]{8,128}$/.test(form.rootPassword);
  const valid =
    pwOk &&
    !!node?.online &&
    !!template &&
    (!template.download || !!form.tplStorage) &&
    NAME_RE.test(form.name.trim()) &&
    CIDR_RE.test(form.ip.trim()) &&
    IP_RE.test(form.gateway.trim()) &&
    !!form.storage &&
    !!form.bridge &&
    form.diskGb >= 1;
  const storage = node?.rootStorages.find((s) => s.name === form.storage);
  const sel = 'mt-1.5 h-10 w-full px-3';

  return (
    <Modal
      open={!!connection}
      wide
      title={started ? `Membuat CT: ${started.name}` : `Buat CT di ${connection?.name ?? ''}`}
      onClose={close}
      footer={
        started ? (
          <Button variant="ghost" onClick={close}>
            Tutup
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Batal
            </Button>
            <Button disabled={!valid} loading={create.isPending} onClick={() => create.mutate()}>
              Buat CT
            </Button>
          </>
        )
      }
    >
      {started ? (
        <div className="flex flex-col gap-3">
          <JobLog
            vmId={started.vmId}
            jobId={started.jobId}
            onDone={(j) =>
              toast.show(
                j.status === 'succeeded' ? 'success' : 'error',
                j.status === 'succeeded'
                  ? 'CT selesai dibuat dan sudah terhubung ke panel (bila opsi hubungkan otomatis aktif).'
                  : 'Pembuatan CT gagal. Baca log untuk penyebab dan langkah berikutnya.',
              )
            }
          />
          <p className="text-sm text-slate-600">
            CT terdaftar di panel dengan login root memakai kunci SSH khusus panel. Bila opsi
            hubungkan otomatis aktif, CT langsung online dan bisa dibuka terminalnya dari panel.
            Untuk memberikannya ke client, buka{' '}
            <Link className="font-medium text-info-fg underline" to="/admin/vms" onClick={close}>
              Admin &gt; Kelola VM
            </Link>
            . Menghapus CT dilakukan lewat Proxmox; panel tidak pernah menghapus apa pun.
          </p>
        </div>
      ) : options.isLoading ? (
        <Skeleton className="h-64" />
      ) : options.error ? (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
          {options.error.message}
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {node?.error && (
            <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Sebagian data node {node.node} tidak terbaca: {node.error}. Periksa hak token di
              Proxmox (lihat docs/DEPLOY.md), lalu muat ulang.
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-node">
                Node
              </label>
              <select
                id="ct-node"
                className={sel}
                value={form.node}
                onChange={(e) => set('node', e.target.value)}
              >
                {options.data?.nodes.map((n) => (
                  <option
                    key={n.node}
                    value={n.node}
                    disabled={!n.online || n.rootStorages.length === 0}
                  >
                    {n.node}
                    {!n.online
                      ? ' (offline)'
                      : ` — CPU ${n.cpuPercent ?? '?'}%, RAM bebas ${n.memFreeBytes != null ? formatBytes(n.memFreeBytes) : '?'}`}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-tpl">
                Sistem operasi (template)
              </label>
              <select
                id="ct-tpl"
                className={sel}
                value={form.tpl}
                onChange={(e) => set('tpl', e.target.value)}
              >
                {tpls.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
              {tpls.length === 0 && (
                <p className="mt-1 text-xs text-amber-700">
                  Tidak ada template Debian/Ubuntu di node ini dan daftar resmi tidak terbaca.
                  Pastikan node punya akses internet.
                </p>
              )}
            </div>
          </div>
          {template?.download && (
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-tst">
                Simpan template unduhan di storage
              </label>
              <select
                id="ct-tst"
                className={sel}
                value={form.tplStorage}
                onChange={(e) => set('tplStorage', e.target.value)}
              >
                {node?.templateStorages.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                    {s.availBytes != null ? ` (${formatBytes(s.availBytes)} bebas)` : ''}
                  </option>
                ))}
              </select>
              {(node?.templateStorages.length ?? 0) === 0 && (
                <div
                  role="alert"
                  className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
                >
                  Tidak ada storage template yang terlihat oleh panel di node {node?.node}. Penyebab
                  paling umum:
                  <ol className="mt-1 ml-4 list-decimal">
                    <li>
                      Storage <code>local</code> belum punya konten{' '}
                      <strong>Container template</strong> (Datacenter &gt; Storage &gt; local &gt;
                      Edit &gt; Content).
                    </li>
                    <li>
                      Token panel belum diberi akses ke storage itu. Jalankan di shell Proxmox:
                      <pre className="mt-1 overflow-x-auto rounded bg-surface/70 p-2 whitespace-pre-wrap">{`pveum role modify PanelVM --privs "Datastore.AllocateTemplate" --append 1
pveum acl modify /storage/local --users panel@pve --roles PanelVM
pveum acl modify /storage/local --tokens 'panel@pve!panel' --roles PanelVM`}</pre>
                    </li>
                  </ol>
                  Setelah itu tutup dan buka lagi wizard ini.
                </div>
              )}
              <p className="mt-1 text-xs text-slate-500">
                Template diunduh sekali dari repositori resmi Proxmox (sekitar 100-200 MB) dan
                dipakai ulang untuk CT berikutnya.
              </p>
            </div>
          )}

          <Input
            label="Nama CT"
            value={form.name}
            onChange={(e) => set('name', e.target.value.toLowerCase())}
            hint="Huruf kecil, angka, dan tanda hubung (2-40 karakter). Dipakai juga sebagai nama host."
            error={form.name && !NAME_RE.test(form.name.trim()) ? 'Nama tidak valid.' : undefined}
            autoComplete="off"
          />

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-cpu">
                CPU (inti)
              </label>
              <select
                id="ct-cpu"
                className={sel}
                value={form.cores}
                onChange={(e) => set('cores', Number(e.target.value))}
              >
                {[1, 2, 4, 8].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-mem">
                RAM
              </label>
              <select
                id="ct-mem"
                className={sel}
                value={form.memoryMb}
                onChange={(e) => set('memoryMb', Number(e.target.value))}
              >
                {MEMORY.map((m) => (
                  <option key={m} value={m}>
                    {m >= 1024 ? `${m / 1024} GB` : `${m} MB`}
                  </option>
                ))}
              </select>
            </div>
            <Input
              label="Disk (GB)"
              type="number"
              min={1}
              value={form.diskGb}
              onChange={(e) => set('diskGb', Number(e.target.value))}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-st">
                Storage disk
              </label>
              <select
                id="ct-st"
                className={sel}
                value={form.storage}
                onChange={(e) => set('storage', e.target.value)}
              >
                {node?.rootStorages.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                    {s.availBytes != null ? ` (${formatBytes(s.availBytes)} bebas)` : ''}
                  </option>
                ))}
              </select>
              {storage?.shared && (
                <p className="mt-1 text-xs text-amber-700">
                  Storage bersama (jaringan): lebih lambat. Disarankan local-lvm.
                </p>
              )}
            </div>
            <div>
              <label className="text-sm font-medium text-slate-700" htmlFor="ct-br">
                Bridge
              </label>
              <select
                id="ct-br"
                className={sel}
                value={form.bridge}
                onChange={(e) => set('bridge', e.target.value)}
              >
                {node?.bridges.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
            <Input
              label="VLAN (opsional)"
              inputMode="numeric"
              value={form.vlan}
              onChange={(e) => set('vlan', e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
              hint="Kosongkan bila tidak memakai VLAN."
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="IP CT beserta prefix"
              value={form.ip}
              onChange={(e) => {
                const ip = e.target.value.trim();
                setForm((f) => {
                  const m =
                    /^([0-9]{1,3}[.][0-9]{1,3}[.][0-9]{1,3})[.][0-9]{1,3}\/[0-9]{1,2}$/.exec(ip);
                  const guess = m ? `${m[1]}.1` : '';
                  const auto =
                    f.gateway === '' || f.gateway === (/^([0-9.]+)\./.exec(f.ip)?.[1] ?? '') + '.1';
                  return { ...f, ip, gateway: auto && guess ? guess : f.gateway };
                });
              }}
              hint="Contoh: 192.168.10.60/24. Pastikan IP belum dipakai perangkat lain."
              error={
                form.ip && !CIDR_RE.test(form.ip.trim())
                  ? 'Format harus 192.168.10.60/24.'
                  : undefined
              }
              autoComplete="off"
            />
            <Input
              label="Gateway"
              value={form.gateway}
              onChange={(e) => set('gateway', e.target.value.trim())}
              hint="Contoh: 192.168.10.1."
              error={form.gateway && !IP_RE.test(form.gateway) ? 'Bukan alamat IPv4.' : undefined}
              autoComplete="off"
            />
            <Input
              label="DNS (opsional)"
              value={form.dns}
              onChange={(e) => set('dns', e.target.value)}
              hint="Maksimal 2 alamat IPv4. Kosong = ikut host Proxmox."
              autoComplete="off"
            />
            <Input
              label="Port SSH"
              inputMode="numeric"
              value={form.sshPort}
              onChange={(e) => set('sshPort', e.target.value.replace(/[^0-9]/g, '').slice(0, 5))}
              hint="Bawaan 22."
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-start">
            <Input
              label="Password root (opsional)"
              value={form.rootPassword}
              onChange={(e) => set('rootPassword', e.target.value.replace(/\s/g, ''))}
              hint="Untuk login lewat konsol Proxmox. Tidak disimpan panel, jadi catat sekarang. Kosongkan bila cukup lewat panel (kunci SSH)."
              error={!pwOk ? 'Minimal 8 karakter, tanpa spasi.' : undefined}
              autoComplete="new-password"
              spellCheck={false}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="sm:mt-7"
              onClick={() => set('rootPassword', randomPassword())}
            >
              Buat acak
            </Button>
          </div>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.autoApprove}
              onChange={(e) => set('autoApprove', e.target.checked)}
            />
            <span>
              Hubungkan ke panel otomatis (setujui host key dan uji login).
              <span className="block text-xs text-slate-500">
                Panel membaca host key langsung dari CT yang baru dibuat, lalu CT langsung bisa
                dikelola dari panel tanpa langkah manual. Matikan bila ingin memeriksa fingerprint
                sendiri.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.tun}
              onChange={(e) => set('tun', e.target.checked)}
            />
            <span>
              Aktifkan perangkat TUN (untuk Tailscale/VPN di dalam CT).
              <span className="block text-xs text-slate-500">
                Butuh Proxmox 8.1 atau lebih baru. Bila ditolak Proxmox, CT tetap dibuat dan log
                menampilkan peringatan.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.nesting}
              onChange={(e) => set('nesting', e.target.checked)}
            />
            <span>
              Izinkan nesting (perlu bila client ingin menjalankan Docker di dalam CT).
              <span className="block text-xs text-slate-500">
                CT dibuat unprivileged (lebih aman).
              </span>
            </span>
          </label>

          <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
            CT dibuat di pool <code>{options.data?.pool}</code>, otomatis menyala saat Proxmox boot,
            dan masuk ke panel dengan login <code>root</code> memakai kunci SSH khusus panel (tanpa
            password). Panel hanya membuat dan menyalakan; tidak pernah menghapus atau mematikan apa
            pun di Proxmox. Biasanya selesai dalam 1-3 menit (lebih lama bila template perlu
            diunduh).
          </p>
        </div>
      )}
    </Modal>
  );
}
