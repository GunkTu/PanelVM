import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, requireActive, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { notFound } from '../../errors.js';

/** Maksimal pengumuman yang ditampilkan sekaligus saat login (terbaru dulu). */
const MAX_SHOWN = 3;

const idParams = z.object({ id: z.string().uuid() });
const title = z
  .string()
  .trim()
  .min(3, 'Judul minimal 3 karakter.')
  .max(120, 'Judul maksimal 120 karakter.');
const body = z
  .string()
  .trim()
  .min(3, 'Isi minimal 3 karakter.')
  .max(4000, 'Isi maksimal 4000 karakter.');
const maxViews = z.number().int().min(1).max(20);

interface Row {
  id: string;
  title: string;
  body: string;
  max_views: number;
  active: number;
  created_at: number;
  updated_at: number;
}

/**
 * Pengumuman pembaruan. Admin menulis (teks biasa; tampilan di browser menampilkan sebagai teks, bukan HTML),
 * pengguna melihatnya sebagai jendela saat login. Satu pengumuman dihitung dilihat SEKALI per sesi login dan
 * berhenti tampil setelah `max_views` kali atau bila pengguna memilih "jangan tampilkan lagi".
 */
export function announcementRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const load = (id: string): Row => {
    const r = db.prepare('SELECT * FROM announcements WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw notFound('Pengumuman');
    return r;
  };

  /** Pengumuman aktif yang masih berhak tampil untuk pengguna ini. */
  app.get('/api/announcements/pending', { onRequest: requireActive }, async (req) => {
    const rows = db
      .prepare(
        `SELECT a.id, a.title, a.body, a.created_at, a.max_views, COALESCE(v.views, 0) AS views
         FROM announcements a
         LEFT JOIN announcement_views v ON v.announcement_id = a.id AND v.user_id = ?
         WHERE a.active = 1 AND COALESCE(v.dismissed, 0) = 0 AND COALESCE(v.views, 0) < a.max_views
         ORDER BY a.created_at DESC LIMIT ?`,
      )
      .all(actor(req).id, MAX_SHOWN) as {
      id: string;
      title: string;
      body: string;
      created_at: number;
      max_views: number;
      views: number;
    }[];
    return {
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        createdAt: r.created_at,
        viewsLeft: r.max_views - r.views - 1, // sisa setelah tampilan ini
      })),
    };
  });

  /** Catat bahwa pengumuman ditampilkan. Dihitung sekali per sesi login walau dipanggil berulang. */
  app.post('/api/announcements/seen', { onRequest: requireActive }, async (req) => {
    const { ids } = z
      .object({ ids: z.array(z.string().uuid()).min(1).max(MAX_SHOWN) })
      .parse(req.body);
    const sessionId = req.auth!.session.id;
    const userId = actor(req).id;
    const now = Date.now();
    db.transaction(() => {
      for (const id of ids) {
        if (!db.prepare('SELECT 1 AS ok FROM announcements WHERE id = ? AND active = 1').get(id))
          continue;
        db.prepare(
          `INSERT INTO announcement_views (announcement_id, user_id, views, last_session_id, last_seen_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(announcement_id, user_id) DO UPDATE SET
             views = views + 1, last_session_id = excluded.last_session_id, last_seen_at = excluded.last_seen_at
           WHERE last_session_id IS NOT excluded.last_session_id`,
        ).run(id, userId, sessionId, now);
      }
    })();
    return { ok: true };
  });

  app.post('/api/announcements/:id/dismiss', { onRequest: requireActive }, async (req) => {
    const { id } = idParams.parse(req.params);
    load(id);
    db.prepare(
      `INSERT INTO announcement_views (announcement_id, user_id, dismissed, last_seen_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(announcement_id, user_id) DO UPDATE SET dismissed = 1`,
    ).run(id, actor(req).id, Date.now());
    return { ok: true };
  });

  // --- admin ---

  const toAdmin = (r: Row) => {
    const stat = db
      .prepare(
        'SELECT COUNT(*) AS seen, COALESCE(SUM(dismissed), 0) AS dismissed FROM announcement_views WHERE announcement_id = ? AND views > 0',
      )
      .get(r.id) as { seen: number; dismissed: number };
    return {
      id: r.id,
      title: r.title,
      body: r.body,
      maxViews: r.max_views,
      active: r.active === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      seenBy: stat.seen,
      dismissedBy: stat.dismissed,
    };
  };

  app.get('/api/admin/announcements', { onRequest: requireAdmin }, async () => ({
    items: (db.prepare('SELECT * FROM announcements ORDER BY created_at DESC').all() as Row[]).map(
      toAdmin,
    ),
  }));

  app.post('/api/admin/announcements', { onRequest: requireAdmin }, async (req, reply) => {
    const b = z
      .object({ title, body, maxViews: maxViews.default(3), active: z.boolean().default(true) })
      .parse(req.body);
    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      'INSERT INTO announcements (id, title, body, max_views, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, b.title, b.body, b.maxViews, b.active ? 1 : 0, actor(req).id, now, now);
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'announcement.create',
      target: b.title,
      result: 'ok',
    });
    reply.code(201);
    return toAdmin(load(id));
  });

  app.patch('/api/admin/announcements/:id', { onRequest: requireAdmin }, async (req) => {
    const { id } = idParams.parse(req.params);
    const b = z
      .object({
        title: title.optional(),
        body: body.optional(),
        maxViews: maxViews.optional(),
        active: z.boolean().optional(),
        /** Tampilkan ulang ke semua pengguna (menghapus hitungan dilihat dan "jangan tampilkan lagi"). */
        resetViews: z.boolean().default(false),
      })
      .refine((v) => Object.keys(v).some((k) => k !== 'resetViews') || v.resetViews, {
        message: 'Tidak ada yang diubah.',
      })
      .parse(req.body);
    const cur = load(id);
    db.transaction(() => {
      db.prepare(
        'UPDATE announcements SET title = ?, body = ?, max_views = ?, active = ?, updated_at = ? WHERE id = ?',
      ).run(
        b.title ?? cur.title,
        b.body ?? cur.body,
        b.maxViews ?? cur.max_views,
        b.active === undefined ? cur.active : b.active ? 1 : 0,
        Date.now(),
        id,
      );
      if (b.resetViews)
        db.prepare('DELETE FROM announcement_views WHERE announcement_id = ?').run(id);
    })();
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'announcement.update',
      target: cur.title,
      result: 'ok',
      meta: { resetViews: b.resetViews, active: b.active },
    });
    return toAdmin(load(id));
  });

  app.delete('/api/admin/announcements/:id', { onRequest: requireAdmin }, async (req) => {
    const { id } = idParams.parse(req.params);
    const cur = load(id);
    db.prepare('DELETE FROM announcements WHERE id = ?').run(id);
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'announcement.delete',
      target: cur.title,
      result: 'ok',
    });
    return { ok: true };
  });
}
