import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { AppError } from '../../errors.js';
import { VM_MODULES, type VmRow } from '../../rbac/index.js';
import { generateKeyPair, scanHostKey } from '../../ssh/connect.js';
import type { JobControl } from '../jobs/service.js';
import { testVm, vmKeyContext } from '../vms/service.js';
import type { ProxmoxClient } from './api.js';
import type { Inventory } from './inventory.js';
import { tunCommand } from './power.js';
import { bad, resolveNetwork, waitForTcp, waitTask } from './provision.js';

const GIB = 1024 ** 3;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Hanya template resmi Proxmox untuk Debian/Ubuntu (varian "standard" yang sudah berisi sshd). */
export const CT_TEMPLATE_FILE =
  /^(debian|ubuntu)-(\d{1,2}(?:\.\d{2})?)-standard_([0-9][A-Za-z0-9.+~-]*)_amd64\.tar\.(?:gz|xz|zst)$/;

export function ctTemplateLabel(file: string): string | null {
  const m = CT_TEMPLATE_FILE.exec(file);
  if (!m) return null;
  return `${m[1] === 'debian' ? 'Debian' : 'Ubuntu'} ${m[2]} (${m[3]})`;
}

export const createCtBody = z.object({
  node: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/, 'Node tidak valid.'),
  template: z.object({
    /** Storage yang berisi (atau akan menerima) file template. */
    storage: z.string().regex(NAME, 'Storage template tidak valid.'),
    file: z.string().regex(CT_TEMPLATE_FILE, 'Template tidak valid.'),
    /** true bila file belum ada di node dan harus diunduh dulu dari repositori resmi Proxmox. */
    download: z.boolean().default(false),
  }),
  name: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/,
      'Nama CT 2-40 karakter: huruf kecil, angka, dan tanda hubung (tidak di awal/akhir). Contoh: web-teman1.',
    ),
  cores: z.number().int().min(1).max(32),
  memoryMb: z.number().int().min(128).max(262144),
  swapMb: z.number().int().min(0).max(65536).default(512),
  diskGb: z.number().int().min(1).max(4096),
  storage: z.string().regex(NAME, 'Storage tidak valid.'),
  bridge: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/, 'Bridge tidak valid.'),
  vlan: z.number().int().min(1).max(4094).optional(),
  ip: z
    .string()
    .trim()
    .regex(/^[0-9./]{9,18}$/, 'Isi IP dengan format 192.168.10.50/24.'),
  gateway: z
    .string()
    .trim()
    .regex(/^[0-9.]{7,15}$/, 'Isi gateway, mis. 192.168.10.1.'),
  dns: z
    .string()
    .trim()
    .max(40)
    .regex(/^[0-9. ,]*$/, 'DNS berisi IP dipisah spasi atau koma.')
    .optional(),
  sshPort: z.number().int().min(1).max(65535).default(22),
  /** Aktifkan perangkat /dev/net/tun (perlu untuk Tailscale/VPN di dalam CT). Butuh Proxmox 8.1+. */
  enableTun: z.boolean().default(true),
  /** Izinkan nesting (perlu untuk Docker di dalam CT). */
  nesting: z.boolean().default(true),
  /**
   * Password root CT (opsional; untuk login konsol Proxmox). Hanya diteruskan ke Proxmox: tidak disimpan, tidak masuk
   * log, audit, atau pesan galat. Tanpa ini, root hanya bisa masuk lewat kunci SSH panel.
   */
  rootPassword: z
    .string()
    .regex(
      /^[\x21-\x7E]{8,128}$/,
      'Password root 8-128 karakter tanpa spasi (huruf, angka, simbol).',
    )
    .optional(),
  /**
   * Setujui host key CT otomatis setelah dibuat: fingerprint dibaca langsung dari CT yang baru saja dibuat panel, lalu
   * koneksi diuji dengan kunci panel. Dengan begitu CT langsung bisa dikelola dari panel.
   */
  autoApproveHostKey: z.boolean().default(true),
});
export type CreateCtInput = z.infer<typeof createCtBody>;

// --- inventori CT ---------------------------------------------------------------------------------------------------

interface RawStorage {
  storage: string;
  shared?: number | boolean;
  type?: string;
  avail?: number;
  active?: number | boolean;
  enabled?: number | boolean;
}
interface RawContent {
  volid?: string;
  size?: number;
}
interface RawApl {
  template?: string;
  type?: string;
  section?: string;
}
const truthy = (v: unknown): boolean => v === 1 || v === true || v === '1';
const safe = async <T>(p: Promise<T>): Promise<T | null> => {
  try {
    return await p;
  } catch {
    return null;
  }
};

export interface CtNodeInventory {
  node: string;
  online: boolean;
  cpuPercent: number | null;
  cpuCores: number | null;
  memFreeBytes: number | null;
  /** Storage untuk disk CT (content rootdir). */
  rootStorages: { name: string; type: string; availBytes: number | null; shared: boolean }[];
  /** Storage tempat file template disimpan (content vztmpl). */
  templateStorages: { name: string; availBytes: number | null }[];
  /** Template yang sudah ada di node. */
  present: { storage: string; file: string; label: string; sizeBytes: number | null }[];
  /** Template resmi yang bisa diunduh (belum ada di node). */
  available: { file: string; label: string }[];
  bridges: string[];
  error?: string;
}

/** Kumpulkan pilihan untuk wizard Buat CT dengan panggilan baca-saja. Node offline dilewati. */
export async function collectCtInventory(
  client: ProxmoxClient,
  inv: Inventory,
): Promise<CtNodeInventory[]> {
  return Promise.all(
    inv.nodes.map(async (n): Promise<CtNodeInventory> => {
      const base: CtNodeInventory = {
        node: n.node,
        online: n.online,
        cpuPercent: n.cpuPercent,
        cpuCores: n.cpuCores,
        memFreeBytes: n.memFreeBytes,
        rootStorages: [],
        templateStorages: [],
        present: [],
        available: [],
        bridges: n.bridges,
      };
      if (!n.online) return base;
      const usable = (s: RawStorage) =>
        (s.enabled === undefined || truthy(s.enabled)) &&
        (s.active === undefined || truthy(s.active));
      const [root, tpl, apl] = await Promise.all([
        safe(client.get<RawStorage[]>(`/nodes/${n.node}/storage`, { content: 'rootdir' })),
        safe(client.get<RawStorage[]>(`/nodes/${n.node}/storage`, { content: 'vztmpl' })),
        safe(client.get<RawApl[]>(`/nodes/${n.node}/aplinfo`)),
      ]);
      const errors: string[] = [];
      if (root)
        base.rootStorages = root.filter(usable).map((s) => ({
          name: s.storage,
          type: s.type ?? '',
          availBytes: s.avail ?? null,
          shared: truthy(s.shared),
        }));
      else errors.push('storage disk CT tidak terbaca');
      if (tpl)
        base.templateStorages = tpl
          .filter(usable)
          .map((s) => ({ name: s.storage, availBytes: s.avail ?? null }));
      else errors.push('storage template tidak terbaca');
      await Promise.all(
        base.templateStorages.map(async (st) => {
          const items = await safe(
            client.get<RawContent[]>(`/nodes/${n.node}/storage/${st.name}/content`, {
              content: 'vztmpl',
            }),
          );
          for (const it of items ?? []) {
            const file = it.volid?.split('/').pop() ?? '';
            const label = ctTemplateLabel(file);
            if (label)
              base.present.push({
                storage: st.name,
                file,
                label,
                sizeBytes: it.size ?? null,
              });
          }
        }),
      );
      base.present.sort((a, b) => a.label.localeCompare(b.label));
      if (apl) {
        const have = new Set(base.present.map((p) => p.file));
        const seen = new Set<string>();
        for (const a of apl) {
          const file = a.template ?? '';
          const label = ctTemplateLabel(file);
          if (!label || have.has(file) || seen.has(file)) continue;
          if (a.type !== undefined && a.type !== 'lxc') continue;
          seen.add(file);
          base.available.push({ file, label });
        }
        base.available.sort((a, b) => b.label.localeCompare(a.label));
      } else errors.push('daftar template resmi tidak terbaca (apakah node punya akses internet?)');
      if (errors.length) base.error = errors.join('; ');
      return base;
    }),
  );
}

// --- rencana dan pembuatan --------------------------------------------------------------------------------------------

export interface CtPlan {
  node: CtNodeInventory;
  host: string;
  net0: string;
  nameserver: string | null;
  ostemplate: string;
  download: boolean;
}

/** Periksa masukan terhadap keadaan nyata Proxmox dan data panel. Melempar galat berbahasa Indonesia yang jelas. */
export function planCt(ctx: Ctx, nodes: CtNodeInventory[], input: CreateCtInput): CtPlan {
  const net = resolveNetwork(input);
  const node = nodes.find((n) => n.node === input.node);
  if (!node) throw bad(`Node "${input.node}" tidak ada di cluster ini.`, 'bad_node');
  if (!node.online)
    throw new AppError(409, 'node_offline', `Node "${node.node}" sedang offline. Pilih node lain.`);

  const t = input.template;
  if (t.download) {
    if (!node.templateStorages.some((s) => s.name === t.storage))
      throw bad(
        `Storage "${t.storage}" tidak bisa menyimpan template di node ${node.node}. Pilih storage yang berisi tipe "Container template" (biasanya local).`,
        'bad_template_storage',
      );
    if (!node.available.some((a) => a.file === t.file))
      throw new AppError(
        409,
        'template_unavailable',
        `Template ${t.file} tidak ada di daftar resmi Proxmox untuk node ${node.node}. Muat ulang pilihan lalu pilih template lain.`,
      );
  } else if (!node.present.some((p) => p.storage === t.storage && p.file === t.file)) {
    throw new AppError(
      409,
      'template_missing',
      `Template ${t.file} tidak ada di storage ${t.storage} node ${node.node}. Muat ulang pilihan, atau pilih untuk mengunduhnya.`,
    );
  }

  const storage = node.rootStorages.find((s) => s.name === input.storage);
  if (!storage)
    throw bad(
      `Storage "${input.storage}" tidak bisa dipakai untuk disk CT di node ${node.node}.`,
      'bad_storage',
    );
  if (!node.bridges.includes(input.bridge))
    throw bad(`Bridge "${input.bridge}" tidak ada di node ${node.node}.`, 'bad_bridge');
  if (storage.availBytes !== null && input.diskGb * GIB > storage.availBytes)
    throw new AppError(
      409,
      'storage_full',
      `Ruang di storage ${storage.name} node ${node.node} hanya ${Math.floor(storage.availBytes / GIB)} GB, kurang dari ${input.diskGb} GB. Kecilkan disk atau pilih storage/node lain.`,
    );
  if (ctx.db.prepare('SELECT 1 AS ok FROM vms WHERE name = ?').get(input.name))
    throw new AppError(409, 'vm_name_taken', 'Nama sudah dipakai di panel. Pilih nama lain.');
  if (ctx.db.prepare('SELECT 1 AS ok FROM vms WHERE host = ?').get(net.host))
    throw new AppError(
      409,
      'ip_taken',
      `IP ${net.host} sudah dipakai VM/CT lain di panel. Pilih IP yang belum terpakai.`,
    );
  return {
    node,
    host: net.host,
    net0: `name=eth0,bridge=${input.bridge}${input.vlan ? `,tag=${input.vlan}` : ''},ip=${input.ip},gw=${input.gateway}`,
    nameserver: net.nameserver,
    ostemplate: `${t.storage}:vztmpl/${t.file}`,
    download: t.download,
  };
}

export interface ProvisionCtDeps {
  ctx: Ctx;
  client: ProxmoxClient;
  connectionId: string;
  pool: string;
  vm: VmRow;
  input: CreateCtInput;
  plan: CtPlan;
  log: (text: string) => void;
  ctl?: JobControl;
  pollMs?: number;
  sshWaitMs?: number;
}

/** Buat CT baru dan daftarkan ke panel. TIDAK PERNAH menghapus apa pun di Proxmox. */
export async function provisionCt(d: ProvisionCtDeps): Promise<void> {
  const { ctx, client, plan, input, vm, log } = d;
  const pollMs = d.pollMs ?? 2000;
  const task = { timeoutMs: 15 * 60_000, pollMs };
  const target = plan.node.node;
  let step = 'mengambil nomor CT';
  let vmid: number | null = null;
  let created = false;
  try {
    log(`Membuat CT "${input.name}" di node ${target}.\n`);
    const nextId = Number(await client.get<string | number>('/cluster/nextid'));
    if (!Number.isInteger(nextId) || nextId < 100)
      throw new AppError(502, 'bad_vmid', 'Proxmox memberi nomor CT yang tidak valid.');
    vmid = nextId;
    log(`Nomor CT di Proxmox: ${vmid}.\n`);

    if (plan.download) {
      step = 'mengunduh template';
      log(
        `[1/5] Mengunduh template ${input.template.file} ke storage ${input.template.storage} (bisa beberapa menit)...\n`,
      );
      const upid = await client.post<string>(`/nodes/${target}/aplinfo`, {
        storage: input.template.storage,
        template: input.template.file,
      });
      await waitTask(client, target, upid, { timeoutMs: 30 * 60_000, pollMs });
      log('Template siap.\n');
    } else log('[1/5] Template sudah ada di node, tidak perlu diunduh.\n');

    step = 'membuat container';
    log(`[2/5] Membuat container di storage ${input.storage} (${input.diskGb} GB)...\n`);
    const createUpid = await client.post<string>(`/nodes/${target}/lxc`, {
      vmid,
      ostemplate: plan.ostemplate,
      hostname: input.name,
      cores: input.cores,
      memory: input.memoryMb,
      swap: input.swapMb,
      rootfs: `${input.storage}:${input.diskGb}`,
      net0: plan.net0,
      ...(plan.nameserver ? { nameserver: plan.nameserver } : {}),
      // Kunci publik khusus panel; Proxmox menulisnya ke /root/.ssh/authorized_keys di dalam CT.
      'ssh-public-keys': vm.ssh_public_key.trim(),
      unprivileged: 1,
      ...(input.rootPassword ? { password: input.rootPassword } : {}),
      features: input.nesting ? 'nesting=1' : 'nesting=0',
      onboot: 1,
      start: 0,
      pool: d.pool,
      description: 'Dibuat oleh Panel VM',
    });
    await waitTask(client, target, createUpid, task);
    ctx.db
      .prepare(
        "INSERT INTO vm_proxmox (vm_id, connection_id, node, vmid, template_vmid, created_at, kind) VALUES (?, ?, ?, ?, 0, ?, 'lxc')",
      )
      .run(vm.id, d.connectionId, target, vmid, Date.now());
    created = true;
    ctx.audit.record({
      vmId: vm.id,
      action: 'proxmox.ct_created',
      target: `${target}/${vmid}`,
      result: 'ok',
      meta: { template: input.template.file },
    });
    log('Container dibuat.\n');

    if (input.enableTun) {
      step = 'mengaktifkan perangkat TUN';
      try {
        // CT belum menyala, jadi perangkat langsung ada saat boot pertama.
        await client.put(`/nodes/${target}/lxc/${vmid}/config`, {
          dev0: '/dev/net/tun,mode=0666',
        });
        log('Perangkat TUN diaktifkan (siap untuk Tailscale/VPN).\n');
      } catch (e) {
        // Bukan kegagalan fatal: CT tetap jalan, hanya Tailscale yang butuh langkah manual.
        ctx.db.prepare('UPDATE vms SET tun_ok = 0 WHERE id = ?').run(vm.id);
        log(
          `PERINGATAN: perangkat TUN tidak bisa diaktifkan otomatis (${e instanceof AppError ? e.message.slice(0, 160) : 'gagal'}). Biasanya karena Proxmox hanya mengizinkan root@pam (bukan token API) mengatur perangkat CT, atau Proxmox lebih lama dari 8.1. CT tetap dilanjutkan. Untuk Tailscale, admin menjalankan di Shell node: ${tunCommand(vmid)} (halaman Akses Remote menampilkan perintahnya).\n`,
        );
      }
    }

    step = 'menyalakan container';
    log('[3/5] Menyalakan container...\n');
    await waitTask(
      client,
      target,
      await client.post<string>(`/nodes/${target}/lxc/${vmid}/status/start`),
      task,
    );

    step = 'menunggu SSH';
    log(
      `[4/5] Menunggu SSH di ${plan.host}:${input.sshPort} (boot pertama biasanya < 1 menit)...\n`,
    );
    const up = await waitForTcp(
      plan.host,
      input.sshPort,
      d.sshWaitMs ?? 4 * 60_000,
      Math.max(pollMs, 1000),
    );
    if (!up)
      throw new AppError(
        504,
        'ssh_timeout',
        `CT sudah menyala tetapi SSH di ${plan.host}:${input.sshPort} belum menjawab. Periksa IP, gateway, dan firewall (VM panel harus bisa menjangkau CT baru), lalu buka konsol CT di Proxmox dan pastikan openssh-server berjalan.`,
      );

    step = 'membaca host key';
    log('[5/5] Membaca host key SSH...\n');
    const fingerprint = await scanHostKey(plan.host, input.sshPort, () => {});
    log(`Host key CT: ${fingerprint}\n`);
    if (!input.autoApproveHostKey) {
      log(
        `\nLangkah terakhir untuk Anda: buka Admin > Kelola VM, pilih "${input.name}", pindai host key lalu setujui bila fingerprint cocok, kemudian hubungkan ke client.\n`,
      );
      return;
    }

    step = 'menyetujui host key dan menguji koneksi';
    log(
      'Menyetujui host key (dibaca langsung dari CT yang baru dibuat) dan menguji login dengan kunci panel...\n',
    );
    ctx.db
      .prepare(
        'UPDATE vms SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL',
      )
      .run(fingerprint, vm.id);
    ctx.audit.record({
      vmId: vm.id,
      action: 'vm.host_key_approve',
      target: input.name,
      result: 'ok',
      meta: { fingerprint, auto: true },
    });
    const fresh = ctx.db.prepare('SELECT * FROM vms WHERE id = ?').get(vm.id) as VmRow;
    try {
      await testVm(ctx, fresh, () => {});
    } catch {
      throw new AppError(
        502,
        'ssh_login_failed',
        `CT menyala dan SSH menjawab, tetapi login root dengan kunci panel ditolak. Buka konsol CT di Proxmox dan periksa /root/.ssh/authorized_keys serta PermitRootLogin di /etc/ssh/sshd_config (harus prohibit-password atau yes), lalu klik Tes di Admin > Kelola VM.`,
      );
    }
    log(
      `\nCT terhubung ke panel dan berstatus online. Anda bisa langsung mengelolanya (terminal, file, dll.) dari panel. Untuk client: Admin > Kelola VM, pilih "${input.name}", lalu hubungkan ke client.\n`,
    );
  } catch (e) {
    const detail =
      e instanceof AppError ? e.message : 'kesalahan di panel (detail ada di log server)';
    if (created) {
      log(
        `\nCT sudah dibuat di Proxmox (node ${target}, nomor ${vmid}) tetapi gagal saat ${step}. Panel TIDAK menghapusnya. Periksa di Proxmox lalu hapus manual bila tidak diperlukan, atau perbaiki masalahnya.\n`,
      );
    } else {
      log(
        `\nGagal saat ${step}. Belum ada CT yang jadi di Proxmox. Catatan ini di panel bisa dihapus lewat Admin > Kelola VM, lalu coba lagi setelah masalahnya diperbaiki.\n`,
      );
    }
    if (e instanceof AppError) throw e;
    ctx.log?.error({ err: e }, 'proxmox ct provision error');
    throw new AppError(500, 'provision_failed', `Pembuatan CT gagal saat ${step}: ${detail}.`);
  }
}

/** Buat baris di panel (kunci SSH khusus, semua modul aktif, login root). Belum dipakai sampai host key disetujui. */
export function insertCtRow(ctx: Ctx, id: string, input: CreateCtInput, plan: CtPlan): VmRow {
  const pair = generateKeyPair(`panel-${id.slice(0, 8)}`);
  const modules = Object.fromEntries(VM_MODULES.map((m) => [m, true]));
  ctx.db
    .prepare(
      'INSERT INTO vms (id, name, host, ssh_port, ssh_user, ssh_private_key_enc, ssh_public_key, modules_enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      input.name,
      plan.host,
      input.sshPort,
      'root',
      ctx.box.encrypt(pair.privateKey, vmKeyContext(id)),
      pair.publicKey,
      JSON.stringify(modules),
      Date.now(),
    );
  return ctx.db.prepare('SELECT * FROM vms WHERE id = ?').get(id) as VmRow;
}
