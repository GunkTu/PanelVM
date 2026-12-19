import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseStatus } from '../src/modules/tailscale/routes.js';
import { buildPlan } from '../src/modules/software/install.js';
import { parseOsRelease } from '../src/modules/software/status.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

const running = JSON.stringify({
  BackendState: 'Running',
  Self: { HostName: 'vm-budi', TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'] },
  CurrentTailnet: { Name: 'budi@gmail.com' },
});
const needsLogin = JSON.stringify({
  BackendState: 'NeedsLogin',
  AuthURL: 'https://login.tailscale.com/a/abc123def456',
});

describe('parseStatus', () => {
  it('tersambung: IP, nama perangkat, dan tailnet terbaca', () => {
    expect(parseStatus(running)).toEqual({
      state: 'running',
      ips: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
      hostname: 'vm-budi',
      tailnet: 'budi@gmail.com',
      authUrl: null,
    });
  });

  it('menunggu login: tautan login diambil hanya bila berbentuk https yang aman', () => {
    expect(parseStatus(needsLogin)).toMatchObject({
      state: 'needs_login',
      authUrl: 'https://login.tailscale.com/a/abc123def456',
    });
    for (const bad of ['http://x.com/a/1', 'javascript:alert(1)', 'https://x.com/a b', '']) {
      expect(
        parseStatus(JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: bad })).authUrl,
        bad,
      ).toBeNull();
    }
  });

  it('status lain dan keluaran rusak tidak melempar error', () => {
    expect(parseStatus(JSON.stringify({ BackendState: 'Stopped' })).state).toBe('stopped');
    expect(parseStatus('bukan json').state).toBe('unknown');
    expect(parseStatus('{}').state).toBe('unknown');
    expect(
      parseStatus(JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['<script>'] } }))
        .ips,
    ).toEqual([]);
  });
});

describe('rencana pemasangan', () => {
  const ubuntu = parseOsRelease(
    'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nPRETTY_NAME="Ubuntu 24.04"',
  );
  const ctx = { phpVersions: [], pgVersions: [] };

  it('memakai repositori resmi sesuai distro dan codename, dengan urutan kunci, daftar, update, pasang, aktifkan', () => {
    const p = buildPlan({ item: 'tailscale' }, ubuntu, ctx);
    const text = p.steps.map((s) => s.argv.join(' '));
    expect(
      text.some((t) => t.includes('https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg')),
    ).toBe(true);
    expect(
      text.some((t) =>
        t.includes('https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list'),
      ),
    ).toBe(true);
    const install = p.steps.findIndex((s) => s.argv[1] === 'install');
    const update = p.steps.findIndex((s) => s.argv[1] === 'update');
    expect(update).toBeGreaterThan(1);
    expect(install).toBeGreaterThan(update);
    expect(p.steps.at(-1)!.argv).toEqual(['systemctl', 'enable', '--now', 'tailscaled']);
    expect(p.verifyPackages).toEqual(['tailscale']);
  });

  it('menolak OS tanpa codename yang jelas', () => {
    expect(() =>
      buildPlan({ item: 'tailscale' }, parseOsRelease('ID=ubuntu\nPRETTY_NAME=x'), ctx),
    ).toThrow();
    expect(() => buildPlan({ item: 'tailscale' }, parseOsRelease('ID=alpine'), ctx)).toThrow();
  });
});

const execLog: { command: string; stdin: string }[] = [];
let installed = true;
let statusOut = running;
let daemonOff = false;
let tunExists = true;
let upExit = 0;
const fake = await startFakeSsh({
  execLog,
  execExit: (c) => {
    if (/command -v tailscale/.test(c)) return installed ? 0 : 1;
    if (/'tailscale' 'status' '--json'/.test(c)) return daemonOff ? 1 : 0;
    if (/'test' '-c' '\/dev\/net\/tun'/.test(c)) return tunExists ? 0 : 1;
    if (/'tailscale' 'up'/.test(c)) return upExit;
    return 0;
  },
  execOut: (c) =>
    /'tailscale' 'status' '--json'/.test(c)
      ? daemonOff
        ? ''
        : statusOut
      : /journalctl/.test(c)
        ? 'tailscaled: wgengine.NewUserspaceEngine(tun "tailscale0") failed'
        : '',
});
const built = await makeApp();
const { app, ctx: appCtx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';
const url = (p = '') => `/api/vms/${vmId}/tailscale${p}`;
const cmds = () => execLog.map((e) => e.command);

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'VM Budi 1',
      host: '127.0.0.1',
      sshPort: fake.port,
      sshUser: 'root',
    })
  ).json().id as string;
  await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: ownerU.row.id });
  const fp = (await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`)).json().fingerprint;
  await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint: fp });
});
afterAll(async () => {
  await app.close();
  await fake.close();
});

describe('API Tailscale', () => {
  it('otorisasi: tanpa login 401, client lain 404 untuk semua endpoint', async () => {
    execLog.length = 0;
    for (const [m, p] of [
      ['GET', ''],
      ['POST', '/connect'],
      ['POST', '/disconnect'],
      ['POST', '/logout'],
    ] as const) {
      expect((await call(app, null, m, url(p), m === 'POST' ? {} : undefined)).statusCode, p).toBe(
        401,
      );
      expect((await call(app, other, m, url(p), m === 'POST' ? {} : undefined)).statusCode, p).toBe(
        404,
      );
    }
    expect(execLog).toHaveLength(0);
  });

  it('status: belum terpasang dan sudah tersambung', async () => {
    installed = false;
    expect((await call(app, owner, 'GET', url())).json()).toMatchObject({
      installed: false,
      state: 'not_installed',
    });
    installed = true;
    statusOut = running;
    const r = (await call(app, owner, 'GET', url())).json();
    expect(r).toMatchObject({ installed: true, state: 'running', sshUser: 'root' });
    expect(r.ips[0]).toBe('100.101.102.103');
  });

  it('connect: nama perangkat dari nama VM, subnet route dan DNS tailnet dimatikan, tautan login dikembalikan', async () => {
    execLog.length = 0;
    statusOut = needsLogin;
    const r = await call(app, owner, 'POST', url('/connect'), {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      state: 'needs_login',
      authUrl: 'https://login.tailscale.com/a/abc123def456',
    });
    const up = cmds().find((c) => c.includes("'tailscale' 'up'"))!;
    expect(up).toContain("'--hostname=vm-budi-1'");
    expect(up).toContain("'--accept-dns=false'");
    expect(up).toContain("'--accept-routes=false'");
    expect(up).not.toContain('advertise');
    expect(up).not.toContain('auth-key');
  });

  it('connect: bila sudah tersambung tidak menjalankan up lagi; hostname tidak valid ditolak', async () => {
    execLog.length = 0;
    statusOut = running;
    await call(app, owner, 'POST', url('/connect'), { hostname: 'laptop-saya' });
    expect(cmds().some((c) => c.includes("'tailscale' 'up'"))).toBe(false);
    for (const bad of ['Huruf Besar', 'a;b', '-awal', 'x'.repeat(60), '$(id)', '']) {
      expect(
        (await call(app, owner, 'POST', url('/connect'), { hostname: bad })).statusCode,
        bad,
      ).toBe(400);
    }
  });

  it('layanan mati tanpa /dev/net/tun (CT): status memberi tahu TUN hilang dan connect menjelaskan langkahnya', async () => {
    daemonOff = true;
    tunExists = false;
    const st = (await call(app, owner, 'GET', url())).json();
    expect(st).toMatchObject({ state: 'daemon_off', tun: false });
    expect(st.reason).toContain('tailscale0');
    const r = await call(app, owner, 'POST', url('/connect'), {});
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('tailscale_daemon_off');
    expect(r.json().message).toContain('/dev/net/tun');
    expect(r.json().message).toContain('Proxmox');
    daemonOff = false;
    tunExists = true;
  });

  it('layanan mati padahal TUN ada: pesan memuat log terakhir; up yang gagal dilaporkan', async () => {
    daemonOff = true;
    execLog.length = 0;
    const r = await call(app, owner, 'POST', url('/connect'), {});
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toContain('Log terakhir');
    const c = cmds();
    expect(c.findIndex((x) => x.includes("'reset-failed'"))).toBeGreaterThanOrEqual(0);
    expect(c.findIndex((x) => x.includes("'reset-failed'"))).toBeLessThan(
      c.findIndex((x) => x.includes("'--now'")),
    );
    daemonOff = false;
    statusOut = JSON.stringify({ BackendState: 'Stopped' });
    upExit = 1;
    const f = await call(app, owner, 'POST', url('/connect'), {});
    expect(f.statusCode).toBe(422);
    expect(f.json().error).toBe('tailscale_failed');
    upExit = 124;
    expect((await call(app, owner, 'POST', url('/connect'), {})).statusCode).toBe(200);
    upExit = 0;
    statusOut = running;
  });

  it('status TUN tersimpan: client tidak melihat Akses Remote pada CT tanpa TUN, dan muncul lagi setelah ada', async () => {
    tunExists = false;
    statusOut = running;
    await call(app, owner, 'GET', url());
    expect(appCtx.db.prepare('SELECT tun_ok FROM vms WHERE id = ?').get(vmId)).toEqual({
      tun_ok: 0,
    });
    // VM biasa (bukan CT tertaut Proxmox): tidak disembunyikan karena tun bisa dimuat sendiri.
    expect((await call(app, owner, 'GET', `/api/vms/${vmId}`)).json().tunOk).toBeNull();
    appCtx.db
      .prepare(
        "INSERT INTO vm_proxmox (vm_id, connection_id, node, vmid, template_vmid, kind, created_at) SELECT ?, id, 'pve1', 103, 0, 'lxc', 1 FROM proxmox_connections LIMIT 1",
      )
      .run(vmId);
    const hasConn = appCtx.db.prepare('SELECT 1 AS x FROM vm_proxmox WHERE vm_id = ?').get(vmId);
    if (hasConn)
      expect((await call(app, owner, 'GET', `/api/vms/${vmId}`)).json().tunOk).toBe(false);
    tunExists = true;
    await call(app, owner, 'GET', url());
    expect(appCtx.db.prepare('SELECT tun_ok FROM vms WHERE id = ?').get(vmId)).toEqual({
      tun_ok: 1,
    });
    expect((await call(app, owner, 'GET', `/api/vms/${vmId}`)).json().tunOk).toBeNull();
    appCtx.db.prepare('DELETE FROM vm_proxmox WHERE vm_id = ?').run(vmId);
  });

  it('connect sebelum terpasang dijelaskan', async () => {
    installed = false;
    const r = await call(app, owner, 'POST', url('/connect'), {});
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('tailscale_missing');
    installed = true;
  });

  it('putus dan keluar akun memakai perintah tetap; audit tidak memuat tautan login', async () => {
    execLog.length = 0;
    statusOut = JSON.stringify({ BackendState: 'Stopped' });
    expect((await call(app, owner, 'POST', url('/disconnect'), {})).json().state).toBe('stopped');
    expect(cmds().some((c) => c.includes("'tailscale' 'down'"))).toBe(true);
    await call(app, owner, 'POST', url('/logout'), {});
    expect(cmds().some((c) => c.includes("'tailscale' 'logout'"))).toBe(true);
    const audit = JSON.stringify(
      appCtx.db.prepare("SELECT * FROM audit_logs WHERE action LIKE 'tailscale.%'").all(),
    );
    expect(audit).toContain('tailscale.connect');
    expect(audit).toContain('tailscale.logout');
    expect(audit).not.toContain('abc123def456');
  });
});
