import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, requireActive, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import { notify } from '../notifications/service.js';
import { addMonths, daysLeft, getBilling, statusOf, type BillingRow } from './service.js';

const userParams = z.object({ userId: z.string().uuid() });
const paymentParams = z.object({ userId: z.string().uuid(), paymentId: z.string().uuid() });

const MAX_PRICE = 1_000_000_000;
const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat TTTT-BB-HH, misalnya 2026-12-31.')
  .transform((v, c) => {
    const ts = Date.parse(`${v}T00:00:00Z`);
    const year = new Date(ts).getUTCFullYear();
    if (Number.isNaN(ts) || year < 2020 || year > 2100) {
      c.addIssue({ code: 'custom', message: 'Tanggal tidak valid.' });
      return z.NEVER;
    }
    return ts;
  });
const price = z
  .number({ error: 'Biaya per bulan harus berupa angka.' })
  .int('Biaya per bulan harus bilangan bulat (rupiah).')
  .min(0)
  .max(MAX_PRICE);
const months = z
  .number()
  .int()
  .min(1, 'Minimal 1 bulan.')
  .max(60, 'Maksimal 60 bulan sekali bayar.');
const note = z.string().trim().max(200, 'Catatan maksimal 200 karakter.').default('');

interface PaymentRow {
  id: string;
  user_id: string;
  paid_at: number;
  months: number;
  amount: number;
  period_from: number;
  period_to: number;
  note: string;
  created_at: number;
}

/**
 * Sewa sederhana: admin mengatur tanggal mulai dan biaya per bulan tiap client, lalu mencatat pembayaran
 * (tunai/transfer di luar panel). Client hanya bisa MELIHAT data miliknya sendiri.
 */
export function billingRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const toView = (b: BillingRow, now = Date.now()) => ({
    configured: true as const,
    startedAt: b.started_at,
    monthlyPrice: b.monthly_price,
    paidUntil: b.paid_until,
    daysLeft: daysLeft(b.paid_until, now),
    status: statusOf(b.paid_until, now),
    previewMode: b.preview_mode,
    previewExtraMonths: b.preview_extra_months,
    /** Batas akhir preview web; null = tidak terikat masa sewa (permanen). */
    previewUntil:
      b.preview_mode === 'permanent' ? null : addMonths(b.paid_until, b.preview_extra_months),
  });

  const payments = (userId: string): PaymentRow[] =>
    db
      .prepare(
        'SELECT * FROM billing_payments WHERE user_id = ? ORDER BY paid_at DESC, created_at DESC',
      )
      .all(userId) as PaymentRow[];
  const toPayment = (p: PaymentRow) => ({
    id: p.id,
    paidAt: p.paid_at,
    months: p.months,
    amount: p.amount,
    periodFrom: p.period_from,
    periodTo: p.period_to,
    note: p.note,
  });

  const loadClient = (userId: string): { id: string; email: string } => {
    const u = db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(userId) as
      { id: string; email: string; role: string } | undefined;
    if (!u || u.role !== 'client') throw notFound('Akun client');
    return u;
  };

  // --- client: lihat milik sendiri ---

  app.get('/api/billing/me', { onRequest: requireActive }, async (req) => {
    const user = actor(req);
    const b = user.role === 'client' ? getBilling(db, user.id) : undefined;
    if (!b) return { configured: false as const };
    return { ...toView(b), payments: payments(user.id).map(toPayment) };
  });

  // --- admin ---

  app.get('/api/admin/billing', { onRequest: requireAdmin }, async () => {
    const rows = db
      .prepare(
        `SELECT u.id AS user_id, u.email, u.status AS user_status, b.started_at, b.monthly_price, b.paid_until,
                b.preview_mode, b.preview_extra_months, b.note
         FROM users u LEFT JOIN billing_accounts b ON b.user_id = u.id
         WHERE u.role = 'client' ORDER BY u.email`,
      )
      .all() as (Partial<BillingRow> & {
      user_id: string;
      email: string;
      user_status: string;
    })[];
    const now = Date.now();
    return {
      items: rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        userStatus: r.user_status,
        ...(r.paid_until === undefined || r.paid_until === null
          ? { configured: false as const }
          : { ...toView(r as BillingRow, now), note: r.note ?? '' }),
      })),
    };
  });

  app.get('/api/admin/billing/:userId', { onRequest: requireAdmin }, async (req) => {
    const { userId } = userParams.parse(req.params);
    const u = loadClient(userId);
    const b = getBilling(db, userId);
    return {
      userId,
      email: u.email,
      ...(b ? { ...toView(b), note: b.note } : { configured: false as const }),
      payments: payments(userId).map(toPayment),
    };
  });

  /** Atur (atau buat) data sewa. `months` hanya dipakai saat membuat: jumlah bulan yang sudah dibayar sejak tanggal mulai. */
  app.put('/api/admin/billing/:userId', { onRequest: requireAdmin }, async (req) => {
    const { userId } = userParams.parse(req.params);
    const body = z
      .object({
        startedAt: dateStr,
        monthlyPrice: price,
        months: z.number().int().min(0).max(60).default(0),
        previewMode: z.enum(['follow', 'permanent']).default('follow'),
        previewExtraMonths: z.number().int().min(0).max(120).default(0),
        note,
      })
      .parse(req.body);
    const u = loadClient(userId);
    const now = Date.now();
    const cur = getBilling(db, userId);
    db.transaction(() => {
      if (!cur) {
        const paidUntil = addMonths(body.startedAt, body.months);
        db.prepare(
          `INSERT INTO billing_accounts (user_id, started_at, monthly_price, paid_until, preview_mode,
             preview_extra_months, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          userId,
          body.startedAt,
          body.monthlyPrice,
          paidUntil,
          body.previewMode,
          body.previewExtraMonths,
          body.note,
          now,
          now,
        );
        if (body.months > 0) {
          db.prepare(
            `INSERT INTO billing_payments (id, user_id, paid_at, months, amount, period_from, period_to, note, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            randomUUID(),
            userId,
            body.startedAt,
            body.months,
            body.monthlyPrice * body.months,
            body.startedAt,
            paidUntil,
            'Pembayaran awal',
            actor(req).id,
            now,
          );
        }
      } else {
        db.prepare(
          `UPDATE billing_accounts SET started_at = ?, monthly_price = ?, preview_mode = ?,
             preview_extra_months = ?, note = ?, updated_at = ? WHERE user_id = ?`,
        ).run(
          body.startedAt,
          body.monthlyPrice,
          body.previewMode,
          body.previewExtraMonths,
          body.note,
          now,
          userId,
        );
      }
    })();
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: cur ? 'billing.update' : 'billing.create',
      target: u.email,
      result: 'ok',
      meta: {
        monthlyPrice: body.monthlyPrice,
        previewMode: body.previewMode,
        previewExtraMonths: body.previewExtraMonths,
      },
    });
    if (!cur) {
      notify(
        db,
        userId,
        'billing_created',
        'Data sewa diatur',
        'Admin sudah mengatur masa sewa Anda. Lihat rinciannya di menu Langganan.',
      );
    }
    return toView(getBilling(db, userId)!);
  });

  /** Catat pembayaran: masa sewa diperpanjang dari akhir masa sewa saat ini (atau dari hari ini bila sudah habis). */
  app.post(
    '/api/admin/billing/:userId/payments',
    { onRequest: requireAdmin },
    async (req, reply) => {
      const { userId } = userParams.parse(req.params);
      const body = z
        .object({
          months,
          amount: z
            .number()
            .int()
            .min(0)
            .max(MAX_PRICE * 60)
            .optional(),
          paidAt: dateStr.optional(),
          note,
        })
        .parse(req.body);
      const u = loadClient(userId);
      const b = getBilling(db, userId);
      if (!b) {
        throw new AppError(
          409,
          'billing_missing',
          'Data sewa client ini belum diatur. Atur dulu tanggal mulai dan biaya per bulan, baru catat pembayaran.',
        );
      }
      const now = Date.now();
      const from = Math.max(b.paid_until, now);
      const to = addMonths(from, body.months);
      const amount = body.amount ?? b.monthly_price * body.months;
      const id = randomUUID();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO billing_payments (id, user_id, paid_at, months, amount, period_from, period_to, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          userId,
          body.paidAt ?? now,
          body.months,
          amount,
          from,
          to,
          body.note,
          actor(req).id,
          now,
        );
        db.prepare(
          'UPDATE billing_accounts SET paid_until = ?, notified_stage = 0, updated_at = ? WHERE user_id = ?',
        ).run(to, now, userId);
      })();
      audit.record({
        userId: actor(req).id,
        ip: req.ip,
        action: 'billing.payment',
        target: u.email,
        result: 'ok',
        meta: { months: body.months, amount },
      });
      notify(
        db,
        userId,
        'billing_paid',
        'Pembayaran sewa dicatat',
        `Pembayaran ${body.months} bulan dicatat. Masa sewa Anda kini berlaku sampai ${new Date(to).toISOString().slice(0, 10)}.`,
      );
      reply.code(201);
      return { ...toView(getBilling(db, userId)!), payments: payments(userId).map(toPayment) };
    },
  );

  /** Batalkan pembayaran TERAKHIR (salah catat): masa sewa kembali ke sebelum pembayaran itu. */
  app.delete(
    '/api/admin/billing/:userId/payments/:paymentId',
    { onRequest: requireAdmin },
    async (req) => {
      const { userId, paymentId } = paymentParams.parse(req.params);
      const u = loadClient(userId);
      const last = db
        .prepare(
          'SELECT * FROM billing_payments WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        )
        .get(userId) as PaymentRow | undefined;
      if (!last || last.id !== paymentId) {
        throw new AppError(
          409,
          'not_last_payment',
          'Hanya pembayaran terakhir yang bisa dibatalkan. Batalkan yang lebih baru dulu, atau catat koreksi sebagai pembayaran baru.',
        );
      }
      db.transaction(() => {
        db.prepare('DELETE FROM billing_payments WHERE id = ?').run(paymentId);
        db.prepare(
          'UPDATE billing_accounts SET paid_until = ?, notified_stage = 0, updated_at = ? WHERE user_id = ?',
        ).run(last.period_from, Date.now(), userId);
      })();
      audit.record({
        userId: actor(req).id,
        ip: req.ip,
        action: 'billing.payment_void',
        target: u.email,
        result: 'ok',
        meta: { months: last.months, amount: last.amount },
      });
      return { ...toView(getBilling(db, userId)!), payments: payments(userId).map(toPayment) };
    },
  );
}
