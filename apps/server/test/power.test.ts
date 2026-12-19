import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  hasOpenssl,
  makeCert,
  PVE_SECRET,
  PVE_TOKEN_ID,
  startFakePve,
  type FakePve,
  type FakePveOptions,
} from './fakePve.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

describe.skipIf(!hasOpenssl)('tombol restart VM', () => {
  const pveOpts: FakePveOptions = {};
  const tls = makeCert();
  let fake: FakePve;
  let app: FastifyInstance;
  let ctx: Awaited<ReturnType<typeof makeApp>>['ctx'];
  let admin: Client, owner: Client, other: Client;
  let linked = '';
  let manual = '';
  let ct = '';
  let connId = '';

  beforeAll(async () => {
    fake = await startFakePve(tls, pveOpts);
    const built = await makeApp();
    app = built.app;
    ctx = built.ctx;
    admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
    const ownerU = await seedUser(built, 'pemilik@contoh.com');
    owner = await login(app, ownerU);
    other = await login(app, await seedUser(built, 'lain@contoh.com'));
    const conn = await call(app, admin, 'POST', '/api/admin/proxmox', {
      name: 'Cluster uji',
      endpoints: [{ url: fake.url, fingerprint: tls.fingerprint }],
      tokenId: PVE_TOKEN_ID,
      tokenSecret: PVE_SECRET,
    });
    const mk = async (name: string) =>
      (
        await call(app, admin, 'POST', '/api/vms', { name, host: '127.0.0.1', sshUser: 'root' })
      ).json().id as string;
    linked = await mk('vm-tertaut');
    manual = await mk('vm-manual');
    ct = await mk('ct-tertaut');
    connId = conn.json().id as string;
    await call(app, admin, 'PUT', `/api/vms/${linked}/assignment`, { userId: ownerU.row.id });
    ctx.db
      .prepare(
        'INSERT INTO vm_proxmox (vm_id, connection_id, node, vmid, template_vmid, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(linked, conn.json().id, 'pve1', 101, 9000, Date.now());
    ctx.db
      .prepare(
        "INSERT INTO vm_proxmox (vm_id, connection_id, node, vmid, template_vmid, kind, created_at) VALUES (?, ?, 'pve1', 103, 0, 'lxc', ?)",
      )
      .run(ct, connId, Date.now());
    await call(app, admin, 'PUT', `/api/vms/${ct}/assignment`, { userId: ownerU.row.id });
  });
  afterAll(async () => {
    await app.close();
    await fake.close();
    tls.cleanup();
  });

  const reboots = () => fake.requests.filter((r) => /status\/reboot$/.test(r.path));

  it('otorisasi: tanpa login 401, client lain 404, tidak ada panggilan ke Proxmox', async () => {
    fake.requests.length = 0;
    expect((await call(app, null, 'POST', `/api/vms/${linked}/power/reboot`, {})).statusCode).toBe(
      401,
    );
    expect((await call(app, other, 'POST', `/api/vms/${linked}/power/reboot`, {})).statusCode).toBe(
      404,
    );
    expect((await call(app, other, 'GET', `/api/vms/${linked}/power`)).statusCode).toBe(404);
    expect(reboots()).toHaveLength(0);
  });

  it('status daya: tersedia untuk VM bertaut, tidak untuk VM manual', async () => {
    const a = await call(app, owner, 'GET', `/api/vms/${linked}/power`);
    expect(a.json()).toEqual({ available: true, status: 'running', kind: 'qemu' });
    const b = await call(app, admin, 'GET', `/api/vms/${manual}/power`);
    expect(b.json()).toEqual({ available: false, status: null, kind: null });
  });

  it('pemilik me-restart VM-nya: reboot dikirim ke node dan vmid yang benar, tercatat di audit', async () => {
    fake.requests.length = 0;
    const r = await call(app, owner, 'POST', `/api/vms/${linked}/power/reboot`, {});
    expect(r.statusCode).toBe(200);
    expect(reboots().map((x) => [x.method, x.path])).toEqual([
      ['POST', '/nodes/pve1/qemu/101/status/reboot'],
    ]);
    const rows = JSON.stringify(
      ctx.db
        .prepare("SELECT action, target, result FROM audit_logs WHERE action = 'vm.reboot'")
        .all(),
    );
    expect(rows).toContain('vm-tertaut');
    expect(rows).not.toContain(PVE_SECRET);
  });

  it('VM manual: ditolak dengan petunjuk, tanpa panggilan ke Proxmox', async () => {
    fake.requests.length = 0;
    const r = await call(app, admin, 'POST', `/api/vms/${manual}/power/reboot`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('power_unavailable');
    expect(fake.requests).toHaveLength(0);
  });

  it('aktifkan TUN ditolak Proxmox (token bukan root@pam): admin mendapat perintah pct yang tepat dan tidak ada reboot', async () => {
    pveOpts.forbidConfig = 'VM.Config.Options';
    fake.requests.length = 0;
    const r = await call(app, admin, 'POST', `/api/vms/${ct}/power/enable-tun`, {});
    pveOpts.forbidConfig = undefined;
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('tun_needs_root');
    expect(r.json().message).toContain(
      'pct set 103 --dev0 /dev/net/tun,mode=0666 && pct reboot 103',
    );
    expect(fake.requests.some((x) => /reboot$/.test(x.path))).toBe(false);
    const p = (await call(app, admin, 'GET', `/api/vms/${ct}/power`)).json();
    expect(p).toMatchObject({ kind: 'lxc', node: 'pve1', vmid: 103 });
    const c = (await call(app, owner, 'GET', `/api/vms/${ct}/power`)).json();
    expect(c.vmid).toBeUndefined();
  });

  it('aktifkan TUN pada CT: hanya admin; config dev0 lalu reboot CT yang benar, tercatat di audit', async () => {
    fake.requests.length = 0;
    for (const c of [null, owner, other]) {
      const r = await call(app, c, 'POST', `/api/vms/${ct}/power/enable-tun`, {});
      expect([401, 403, 404]).toContain(r.statusCode);
    }
    expect(fake.requests).toHaveLength(0);
    const r = await call(app, admin, 'POST', `/api/vms/${ct}/power/enable-tun`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, restarted: true });
    expect(fake.requests.map((x) => [x.method, x.path])).toEqual([
      ['PUT', '/nodes/pve1/lxc/103/config'],
      ['POST', '/nodes/pve1/lxc/103/status/reboot'],
    ]);
    expect(
      ctx.db.prepare("SELECT result FROM audit_logs WHERE action = 'vm.enable_tun'").all(),
    ).toContainEqual({ result: 'ok' });
  });

  it('aktifkan TUN tanpa restart, dan menolak VM biasa atau VM tanpa tautan', async () => {
    fake.requests.length = 0;
    const r = await call(app, admin, 'POST', `/api/vms/${ct}/power/enable-tun`, { restart: false });
    expect(r.json()).toEqual({ ok: true, restarted: false });
    expect(fake.requests.map((x) => x.path)).toEqual(['/nodes/pve1/lxc/103/config']);
    fake.requests.length = 0;
    for (const id of [linked, manual]) {
      const x = await call(app, admin, 'POST', `/api/vms/${id}/power/enable-tun`, {});
      expect(x.statusCode).toBe(409);
      expect(x.json().error).toBe('tun_unavailable');
    }
    expect(fake.requests).toHaveLength(0);
  });
});
