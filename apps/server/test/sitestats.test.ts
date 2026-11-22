import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  aggregate,
  HOUR_MS,
  parseChunks,
  parseLine,
  statsScript,
  topN,
} from '../src/modules/sitestats/parse.js';
import { startFakeSsh } from './fakeSsh.js';
import { call, login, makeApp, seedUser, type Client } from './helpers.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');
/** Baris log "combined" (zona UTC) untuk waktu tertentu. */
function logLine(
  ms: number,
  o: {
    ip?: string;
    method?: string;
    path?: string;
    status?: number;
    bytes?: number;
    ref?: string;
    ua?: string;
  } = {},
): string {
  const d = new Date(ms);
  const t = `${p2(d.getUTCDate())}/${MON[d.getUTCMonth()]}/${d.getUTCFullYear()}:${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000`;
  return `${o.ip ?? '1.2.3.4'} - - [${t}] "${o.method ?? 'GET'} ${o.path ?? '/'} HTTP/1.1" ${o.status ?? 200} ${o.bytes ?? 1000} "${o.ref ?? '-'}" "${o.ua ?? 'Mozilla/5.0 (X11; Linux) Firefox/120'}"`;
}

describe('parseLine', () => {
  const T = Date.UTC(2026, 9, 10, 13, 55, 36);

  it('halaman HTML = tampilan; query dibuang; jam dibulatkan ke UTC', () => {
    const r = parseLine(logLine(T, { path: '/blog/post-1?utm=abc&token=rahasia' }), 'a.com')!;
    expect(r).toMatchObject({
      path: '/blog/post-1',
      status: 200,
      bytes: 1000,
      view: true,
      bot: false,
      method: 'GET',
    });
    expect(r.hour).toBe(Date.UTC(2026, 9, 10, 13));
  });

  it('zona waktu di log dikonversi ke UTC', () => {
    const line = '1.2.3.4 - - [10/Oct/2026:20:05:00 +0700] "GET / HTTP/1.1" 200 5 "-" "x"';
    expect(parseLine(line, 'a.com')!.hour).toBe(Date.UTC(2026, 9, 10, 13));
  });

  it('aset statis, POST, redirect, dan error bukan tampilan', () => {
    expect(parseLine(logLine(T, { path: '/app.js' }), 'a.com')!.view).toBe(false);
    expect(parseLine(logLine(T, { path: '/img/a.PNG' }), 'a.com')!.view).toBe(false);
    expect(parseLine(logLine(T, { method: 'POST', path: '/form' }), 'a.com')!.view).toBe(false);
    expect(parseLine(logLine(T, { status: 301 }), 'a.com')!.view).toBe(false);
    expect(parseLine(logLine(T, { status: 404 }), 'a.com')!.view).toBe(false);
    expect(parseLine(logLine(T, { status: 304 }), 'a.com')!.view).toBe(true);
  });

  it('bot dikenali dari user agent dan tidak dihitung sebagai tampilan', () => {
    for (const ua of ['Googlebot/2.1', 'curl/8.0', 'UptimeRobot/2.0', 'python-requests/2.31']) {
      const r = parseLine(logLine(T, { ua }), 'a.com')!;
      expect(r.bot, ua).toBe(true);
      expect(r.view, ua).toBe(false);
    }
  });

  it('perujuk: host eksternal dicatat, domain sendiri dan "-" tidak', () => {
    expect(
      parseLine(logLine(T, { ref: 'https://www.google.com/search?q=x' }), 'a.com')!.referrerHost,
    ).toBe('www.google.com');
    expect(
      parseLine(logLine(T, { ref: 'https://a.com/halaman' }), 'a.com')!.referrerHost,
    ).toBeNull();
    expect(parseLine(logLine(T, { ref: '-' }), 'a.com')!.referrerHost).toBeNull();
    expect(parseLine(logLine(T, { ref: 'bukan-url' }), 'a.com')!.referrerHost).toBeNull();
  });

  it('baris rusak atau tidak lengkap diabaikan tanpa error', () => {
    for (const bad of [
      '',
      'sampah',
      '1.2.3.4 - - [bukan tanggal] "GET / HTTP/1.1" 200 5 "-" "x"',
      '1.2.3.4 - - [10/Xxx/2026:20:05:00 +0700] "GET / HTTP/1.1" 200 5 "-" "x"',
    ])
      expect(parseLine(bad, 'a.com'), bad).toBeNull();
    // permintaan rusak (request line kosong) tetap terhitung sebagai permintaan, bukan tampilan
    const odd = parseLine('1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "-" 400 0 "-" "-"', 'a.com');
    expect(odd?.view).toBe(false);
  });
});

describe('aggregate', () => {
  const T = Date.UTC(2026, 9, 10, 13, 10, 0);

  it('menghitung permintaan, tampilan, bot, status, bandwidth, unik, dan daftar teratas per jam', () => {
    const lines = [
      logLine(T, { ip: '1.1.1.1', path: '/', ref: 'https://google.com/' }),
      logLine(T + 1000, { ip: '1.1.1.1', path: '/a' }),
      logLine(T + 2000, { ip: '2.2.2.2', path: '/', bytes: 500 }),
      logLine(T + 3000, { ip: '3.3.3.3', path: '/x.css' }),
      logLine(T + 4000, { ip: '4.4.4.4', path: '/', status: 500 }),
      logLine(T + 5000, { ip: '5.5.5.5', ua: 'Googlebot/2.1' }),
      logLine(T + 6000, { ip: '2.2.2.2', path: '/nope', status: 404 }),
      logLine(T + HOUR_MS, { ip: '9.9.9.9', path: '/' }),
    ];
    const agg = aggregate(lines, 'a.com', 0);
    expect([...agg.keys()].sort()).toEqual([Date.UTC(2026, 9, 10, 13), Date.UTC(2026, 9, 10, 14)]);
    const h = agg.get(Date.UTC(2026, 9, 10, 13))!;
    expect(h).toMatchObject({ requests: 7, views: 3, bots: 1, s2: 5, s4: 1, s5: 1, s3: 0 });
    expect(h.bytes).toBe(6500); // 6 x 1000 + 500
    expect(h.ips.size).toBe(4); // bot tidak dihitung sebagai pengunjung
    expect(topN(h.urls)[0]).toEqual(['/', 2]);
    expect(h.refs.get('google.com')).toBe(1);
    expect(h.ipHits.get('1.1.1.1')).toBe(2);
  });

  it('baris lebih tua dari batas dibuang', () => {
    const agg = aggregate([logLine(T)], 'a.com', T + 2 * HOUR_MS);
    expect(agg.size).toBe(0);
  });
});

describe('skrip dan penguraian keluaran', () => {
  it('statsScript membungkus daftar sebagai data heredoc dan menolak delimiter', () => {
    const s = statsScript('a.com /var/log/nginx/a.com.access.log -1\n');
    expect(s).toContain("done <<'PANELVM_LIST'");
    expect(s).toContain('a.com /var/log/nginx/a.com.access.log -1\nPANELVM_LIST');
    expect(() => statsScript('x\nPANELVM_LIST\nrm -rf /\n')).toThrow();
  });

  it('parseChunks memisahkan per domain dan mengabaikan yang dilewati', () => {
    const out =
      '##site a.com 120 500\nbaris1\nbaris2\n##end\n##skip b.com\n##site c.com 0 0\n##end\n';
    expect(parseChunks(out)).toEqual([
      { key: 'a.com', newOffset: 120, size: 500, lines: ['baris1', 'baris2'] },
      { key: 'c.com', newOffset: 0, size: 0, lines: [] },
    ]);
  });
});

// --- pengumpul dan API ---
const chunks: Record<string, string[]> = {};
let logOut: ((command: string) => string) | null = null;
const execLog: { command: string; stdin: string }[] = [];
const fake = await startFakeSsh({
  execLog,
  execOut: (c, stdin) => {
    if (!stdin.includes('PANELVM_LIST')) return logOut?.(c) ?? '';
    const list = stdin.split("<<'PANELVM_LIST'\n")[1]!.split('PANELVM_LIST')[0]!;
    let out = '';
    for (const l of list.split('\n').filter(Boolean)) {
      const key = l.split(' ')[0]!;
      const next = chunks[key]?.shift();
      if (next !== undefined) out += next;
    }
    return out;
  },
});
const built = await makeApp(false, { SITE_STATS_INTERVAL_SEC: '0', METRICS_RETENTION_DAYS: '5' });
const { app, ctx } = built;
let admin: Client, owner: Client, other: Client;
let vmId = '';

const chunk = (key: string, off: number, lines: string[]) =>
  `##site ${key} ${off} 99999\n${lines.join('\n')}${lines.length ? '\n' : ''}##end\n`;
const vmRow = () => ctx.db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId) as never;
const hourly = (domain: string) =>
  ctx.db
    .prepare('SELECT * FROM site_stats_hourly WHERE vm_id = ? AND domain = ? ORDER BY hour')
    .all(vmId, domain) as Record<string, number>[];

beforeAll(async () => {
  admin = await login(app, await seedUser(built, 'admin@contoh.com', 'admin'));
  const ownerU = await seedUser(built, 'pemilik@contoh.com');
  owner = await login(app, ownerU);
  other = await login(app, await seedUser(built, 'lain@contoh.com'));
  vmId = (
    await call(app, admin, 'POST', '/api/vms', {
      name: 'vm-stat',
      host: '127.0.0.1',
      sshPort: fake.port,
      sshUser: 'root',
    })
  ).json().id as string;
  await call(app, admin, 'PUT', `/api/vms/${vmId}/assignment`, { userId: ownerU.row.id });
  const fp = (await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/scan`)).json().fingerprint;
  await call(app, admin, 'POST', `/api/vms/${vmId}/host-key/approve`, { fingerprint: fp });
  const ins = ctx.db.prepare(
    'INSERT INTO sites (id, vm_id, domain, kind, php_version, root_path, web_server, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  ins.run(
    crypto.randomUUID(),
    vmId,
    'blog.contoh.com',
    'laravel',
    '8.3',
    '/var/www/blog.contoh.com',
    'nginx',
    Date.now(),
  );
  ins.run(
    crypto.randomUUID(),
    vmId,
    'toko.contoh.com',
    'php',
    '8.3',
    '/var/www/toko.contoh.com',
    'apache',
    Date.now(),
  );
  ctx.db
    .prepare(
      "INSERT INTO vm_tasks (id, vm_id, kind, name, domain, runtime, workdir, command, port, created_at) VALUES (?, ?, 'app', 'api', 'api.contoh.com', 'node', '/var/www/api.contoh.com', 'npm start', 3001, ?)",
    )
    .run(crypto.randomUUID(), vmId, Date.now());
});
afterAll(async () => {
  await app.close();
  await fake.close();
});

describe('pengumpul', () => {
  const now = Date.now();
  const hour0 = Math.floor(now / HOUR_MS) * HOUR_MS;

  it('pertama kali offset -1; hasil tersimpan per jam; jalur log sesuai web server; app ikut dibaca', async () => {
    execLog.length = 0;
    chunks['blog.contoh.com'] = [
      chunk('blog.contoh.com', 2000, [
        logLine(hour0 + 1000, { ip: '1.1.1.1', path: '/' }),
        logLine(hour0 + 2000, { ip: '2.2.2.2', path: '/a', ref: 'https://google.com/' }),
        logLine(hour0 + 3000, { ip: '2.2.2.2', path: '/logo.png' }),
      ]),
    ];
    chunks['toko.contoh.com'] = [chunk('toko.contoh.com', 0, [])];
    chunks['api.contoh.com'] = [
      chunk('api.contoh.com', 500, [logLine(hour0 + 4000, { ip: '3.3.3.3', path: '/health' })]),
    ];
    const n = await ctx.statsCollector.collectVm(vmRow(), now);
    expect(n).toBe(4);
    const stdin = execLog.find((e) => e.stdin.includes('PANELVM_LIST'))!.stdin;
    expect(stdin).toContain('blog.contoh.com /var/log/nginx/blog.contoh.com.access.log -1');
    expect(stdin).toContain('toko.contoh.com /var/log/apache2/toko.contoh.com.access.log -1');
    expect(stdin).toContain('api.contoh.com /var/log/nginx/api.contoh.com.access.log -1');
    const h = hourly('blog.contoh.com');
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ hour: hour0, requests: 3, views: 2, uniques: 2, s2xx: 3 });
    expect(hourly('api.contoh.com')[0]).toMatchObject({ requests: 1, views: 1 });
  });

  it('pengambilan berikutnya memakai offset tersimpan, menambah angka jam yang sama, dan tidak menghitung IP dua kali', async () => {
    execLog.length = 0;
    chunks['blog.contoh.com'] = [
      chunk('blog.contoh.com', 3500, [
        logLine(hour0 + 5000, { ip: '2.2.2.2', path: '/a' }), // IP lama
        logLine(hour0 + 6000, { ip: '7.7.7.7', path: '/b' }), // IP baru
      ]),
    ];
    await ctx.statsCollector.collectVm(vmRow(), now + 1000);
    const stdin = execLog.find((e) => e.stdin.includes('PANELVM_LIST'))!.stdin;
    expect(stdin).toContain('blog.contoh.com /var/log/nginx/blog.contoh.com.access.log 2000');
    expect(hourly('blog.contoh.com')[0]).toMatchObject({ requests: 5, views: 4, uniques: 3 });
    const top = ctx.db
      .prepare(
        "SELECT hits FROM site_stats_top WHERE vm_id = ? AND domain = 'blog.contoh.com' AND kind = 'url' AND key = '/a'",
      )
      .get(vmId) as { hits: number };
    expect(top.hits).toBe(2);
  });

  it('kunci yang tidak diminta diabaikan; baris lebih tua dari retensi tidak disimpan; keluaran rusak aman', async () => {
    chunks['blog.contoh.com'] = [
      chunk('blog.contoh.com', 9000, [logLine(now - 6 * 24 * HOUR_MS, { path: '/lama' })]) +
        chunk('hantu.contoh.com', 5, [logLine(hour0, { path: '/x' })]),
    ];
    await ctx.statsCollector.collectVm(vmRow(), now + 2000);
    expect(hourly('hantu.contoh.com')).toHaveLength(0);
    expect(hourly('blog.contoh.com')).toHaveLength(1);
    chunks['blog.contoh.com'] = ['sampah tanpa penanda'];
    expect(await ctx.statsCollector.collectVm(vmRow(), now + 3000)).toBe(0);
  });

  it('prune menghapus jam lebih tua dari retensi', () => {
    const old = hour0 - 6 * 24 * HOUR_MS;
    ctx.db
      .prepare(
        "INSERT INTO site_stats_hourly (vm_id, domain, hour, requests) VALUES (?, 'blog.contoh.com', ?, 1)",
      )
      .run(vmId, old);
    ctx.db
      .prepare(
        "INSERT INTO site_stats_top (vm_id, domain, hour, kind, key, hits) VALUES (?, 'blog.contoh.com', ?, 'url', '/x', 1)",
      )
      .run(vmId, old);
    expect(ctx.statsCollector.prune(now)).toBe(2);
    expect(hourly('blog.contoh.com').some((r) => r.hour === old)).toBe(false);
  });
});

describe('API statistik web', () => {
  const url = (p: string) => `/api/vms/${vmId}/webstats${p}`;

  it('otorisasi: tanpa login 401, client lain 404', async () => {
    for (const [m, p] of [
      ['GET', ''],
      ['GET', '/domain?domain=blog.contoh.com'],
      ['POST', '/refresh'],
    ] as const) {
      expect((await call(app, null, m, url(p), m === 'POST' ? {} : undefined)).statusCode, p).toBe(
        401,
      );
      expect((await call(app, other, m, url(p), m === 'POST' ? {} : undefined)).statusCode, p).toBe(
        404,
      );
    }
  });

  it('ringkasan: semua domain, deret jam kontinu (nol bila kosong), dan info retensi', async () => {
    const r = (await call(app, owner, 'GET', url('?range=24h'))).json();
    expect(r.retentionDays).toBe(5);
    expect(r.domains.map((d: { domain: string }) => d.domain).sort()).toEqual([
      'api.contoh.com',
      'blog.contoh.com',
      'toko.contoh.com',
    ]);
    const blog = r.domains.find((d: { domain: string }) => d.domain === 'blog.contoh.com');
    expect(blog).toMatchObject({ kind: 'site', views: 4, requests: 5 });
    expect(r.series).toHaveLength(24);
    expect(r.series.at(-1).requests).toBeGreaterThan(0);
    expect(r.series[0].requests).toBe(0);
    expect((await call(app, owner, 'GET', url('?range=7d'))).statusCode).toBe(400);
    expect((await call(app, owner, 'GET', url('?range=5d'))).json().series).toHaveLength(120);
  });

  it('rincian domain: total, status, dan daftar teratas; domain asing 404', async () => {
    const r = (
      await call(app, owner, 'GET', url('/domain?domain=blog.contoh.com&range=24h'))
    ).json();
    expect(r.totals).toMatchObject({ views: 4, requests: 5, uniques: 3, s2xx: 5 });
    expect(r.topUrls[0]).toEqual({ key: '/a', hits: 2 });
    expect(r.topRefs).toEqual([{ key: 'google.com', hits: 1 }]);
    expect(r.topIps.length).toBeGreaterThan(0);
    expect(r.lastCollectedAt).not.toBeNull();
    expect((await call(app, owner, 'GET', url('/domain?domain=orang.lain.com'))).statusCode).toBe(
      404,
    );
    expect((await call(app, owner, 'GET', url('/domain'))).statusCode).toBe(400);
  });

  it('refresh menjalankan pengumpulan sekarang', async () => {
    chunks['blog.contoh.com'] = [
      chunk('blog.contoh.com', 99, [logLine(Date.now(), { ip: '8.8.8.8', path: '/baru' })]),
    ];
    const r = await call(app, owner, 'POST', url('/refresh'), {});
    expect(r.statusCode).toBe(200);
    expect(r.json().processed).toBe(1);
  });

  it('statistik VM lain tidak bocor', async () => {
    const other2 = (
      await call(app, admin, 'POST', '/api/vms', {
        name: 'vm-lain',
        host: '127.0.0.1',
        sshPort: fake.port,
        sshUser: 'root',
      })
    ).json().id as string;
    const r = (await call(app, admin, 'GET', `/api/vms/${other2}/webstats`)).json();
    expect(r.domains).toEqual([]);
    expect(
      (await call(app, admin, 'GET', `/api/vms/${other2}/webstats/domain?domain=blog.contoh.com`))
        .statusCode,
    ).toBe(404);
  });
});

describe('log respons situs', () => {
  const url = (q: string) => `/api/vms/${vmId}/webstats/logs?${q}`;

  it('otorisasi dan masukan: login wajib, client lain 404, tipe/baris/penyaring divalidasi', async () => {
    expect((await call(app, null, 'GET', url('domain=blog.contoh.com'))).statusCode).toBe(401);
    expect((await call(app, other, 'GET', url('domain=blog.contoh.com'))).statusCode).toBe(404);
    expect((await call(app, owner, 'GET', url('domain=orang.lain.com'))).statusCode).toBe(404);
    expect(
      (await call(app, owner, 'GET', url('domain=blog.contoh.com&type=passwd'))).statusCode,
    ).toBe(400);
    expect((await call(app, owner, 'GET', url('domain=blog.contoh.com&lines=5'))).statusCode).toBe(
      400,
    );
    expect(
      (await call(app, owner, 'GET', url('domain=blog.contoh.com&lines=9999'))).statusCode,
    ).toBe(400);
    expect(
      (await call(app, owner, 'GET', url(`domain=blog.contoh.com&filter=${'x'.repeat(101)}`)))
        .statusCode,
    ).toBe(400);
  });

  it('log akses/error memakai jalur sesuai web server; penyaring dikirim sebagai argumen ber-quote', async () => {
    execLog.length = 0;
    logOut = () => 'baris-1\nbaris-2\n';
    const a = (
      await call(app, owner, 'GET', url('domain=blog.contoh.com&type=access&lines=50'))
    ).json();
    expect(a).toMatchObject({
      type: 'access',
      path: '/var/log/nginx/blog.contoh.com.access.log',
      missing: false,
    });
    expect(a.log).toContain('baris-2');
    const e = (await call(app, owner, 'GET', url('domain=toko.contoh.com&type=error'))).json();
    expect(e.path).toBe('/var/log/apache2/toko.contoh.com.error.log');

    execLog.length = 0;
    const evil = "x'; rm -rf / #";
    await call(app, owner, 'GET', url(`domain=blog.contoh.com&filter=${encodeURIComponent(evil)}`));
    const cmd = execLog.map((x) => x.command).find((c) => c.includes('grep'))!;
    expect(cmd).toContain(String.raw`'x'\''; rm -rf / #'`); // di-quote sebagai satu argumen
    expect(cmd).toContain("'/var/log/nginx/blog.contoh.com.access.log'");
  });

  it('berkas tidak ada dijelaskan; log Laravel hanya untuk situs Laravel', async () => {
    logOut = () => '__NOFILE__\n';
    const r = (await call(app, owner, 'GET', url('domain=blog.contoh.com'))).json();
    expect(r).toMatchObject({ missing: true, log: '' });
    logOut = () => 'laravel baris\n';
    const l = (await call(app, owner, 'GET', url('domain=blog.contoh.com&type=laravel'))).json();
    expect(l.path).toBe('/var/www/blog.contoh.com/storage/logs/laravel.log');
    expect(
      (await call(app, owner, 'GET', url('domain=toko.contoh.com&type=laravel'))).statusCode,
    ).toBe(404);
    expect(
      (await call(app, owner, 'GET', url('domain=api.contoh.com&type=laravel'))).statusCode,
    ).toBe(404);
    logOut = null;
  });
});
