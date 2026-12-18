import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, requireActive, requireAdmin } from '../../auth/plugin.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../errors.js';
import { notify } from '../notifications/service.js';
import {
  addMonths,
  addPeriod,
  daysLeft,
  durationText,
  getBilling,
  statusOf,
  sweepBilling,
  vmOwner,
  type BillingRow,
} from './service.js';

const vmParams = z.object({ vmId: z.string().uuid() });
const paymentParams = z.object({ vmId: z.string().uuid(), paymentId: z.string().uuid() });
const profileParams = z.object({ id: z.coerce.number().int().positive() });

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
  .number({ error: 'Biaya harus berupa angka.' })
  .int('Biaya harus bilangan bulat (rupiah).')
  .min(0)
  .max(MAX_PRICE);
const monthsN = z.number().int().min(0).max(60, 'Maksimal 60 bulan.');
const daysN = z.number().int().min(0).max(366, 'Maksimal 366 hari.');
const note = z.string().trim().max(200, 'Catatan maksimal 200 karakter.').default('');
const planName = z
  .string()
  .trim()
  .min(1, 'Nama paket wajib diisi.')
  .max(30, 'Nama paket maksimal 30 karakter.')
  .regex(/^[\p{L}\p{N} ._+-]+$/u, 'Nama paket hanya boleh huruf, angka, spasi, dan . _ + -');

const duration = (v: { months: number; days: number }) => v.months > 0 || v.days > 0;
const durationMsg = { message: 'Isi lama paket: minimal 1 bulan atau 1 hari.', path: ['months'] };

interface PaymentRow {
  id: string;
  vm_id: string;
  paid_at: number;
  label: string;
  months: number;
  days: number;
  amount: number;
  period_from: number;
  period_to: number;
  note: string;
  created_at: number;
}
interface ProfileRow {
  id: number;
  name: string;
  months: number;
  days: number;
  price: number;
}

/**
 * Sewa PER VM. Admin menerapkan paket (TRIAL, 1 BULAN, 2 BULAN, atau kustom) ke sebuah VM; masa sewa
 * diperpanjang dari akhir masa sewa saat ini. Saat habis, client tidak bisa memakai terminal VM itu dan sesi
 * terminalnya diputus. Client hanya bisa MELIHAT sewa VM miliknya sendiri.
 */
export function billingRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit } = ctx;

  const toView = (b: BillingRow, now = Date.now()) => ({
    configured: true as const,
    planLabel: b.plan_label,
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

  const payments = (vmId: string): PaymentRow[] =>
    db
      .prepare(
        'SELECT * FROM vm_billing_payments WHERE vm_id = ? ORDER BY paid_at DESC, created_at DESC',
      )
      .all(vmId) as PaymentRow[];
  const toPayment = (p: PaymentRow) => ({
    id: p.id,
    paidAt: p.paid_at,
    label: p.label,
    months: p.months,
    days: p.days,
    duration: durationText(p.months, p.days),
    amount: p.amount,
    periodFrom: p.period_from,
    periodTo: p.period_to,
    note: p.note,
  });

  const loadVm = (vmId: string): { id: string; name: string } => {
    const v = db.prepare('SELECT id, name FROM vms WHERE id = ?').get(vmId) as
      { id: string; name: string } | undefined;
    if (!v) throw notFound('VM');
    return v;
  };

  // --- client: lihat sewa VM miliknya sendiri ---

  app.get('/api/billing/me', { onRequest: requireActive }, async (req) => {
    const user = actor(req);
    if (user.role !== 'client') return { items: [] };
    const vms = db
      .prepare(
        `SELECT v.id, v.name FROM vm_access va JOIN vms v ON v.id = va.vm_id
         WHERE va.user_id = ? ORDER BY v.name`,
      )
      .all(user.id) as { id: string; name: string }[];
    const now = Date.now();
    return {
      items: vms.map((v) => {
        const b = getBilling(db, v.id);
        return {
          vmId: v.id,
          vmName: v.name,
          ...(b
            ? { ...toView(b, now), payments: payments(v.id).map(toPayment) }
            : { configured: false as const }),
        };
      }),
    };
  });

  // --- admin: profil paket ---

  const profiles = (): ProfileRow[] =>
    db
      .prepare(
        'SELECT id, name, months, days, price FROM billing_profiles ORDER BY months * 31 + days',
      )
      .all() as ProfileRow[];

  app.get('/api/admin/billing/profiles', { onRequest: requireAdmin }, async () => ({
    items: profiles().map((p) => ({ ...p, duration: durationText(p.months, p.days) })),
  }));

  const profileBody = z
    .object({ name: planName, months: monthsN, days: daysN, price })
    .refine(duration, durationMsg);

  app.post('/api/admin/billing/profiles', { onRequest: requireAdmin }, async (req, reply) => {
    const b = profileBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM billing_profiles WHERE name = ? COLLATE NOCASE').get(b.name))
      throw new AppError(
        409,
        'profile_exists',
        `Paket bernama "${b.name}" sudah ada. Pakai nama lain.`,
      );
    const r = db
      .prepare(
        'INSERT INTO billing_profiles (name, months, days, price, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(b.name, b.months, b.days, b.price, Date.now());
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'billing.profile_create',
      target: b.name,
      result: 'ok',
      meta: { months: b.months, days: b.days, price: b.price },
    });
    reply.code(201);
    return { id: Number(r.lastInsertRowid) };
  });

  app.put('/api/admin/billing/profiles/:id', { onRequest: requireAdmin }, async (req) => {
    const { id } = profileParams.parse(req.params);
    const b = profileBody.parse(req.body);
    if (!db.prepare('SELECT 1 FROM billing_profiles WHERE id = ?').get(id)) throw notFound('Paket');
    if (
      db
        .prepare('SELECT 1 FROM billing_profiles WHERE name = ? COLLATE NOCASE AND id <> ?')
        .get(b.name, id)
    )
      throw new AppError(
        409,
        'profile_exists',
        `Paket bernama "${b.name}" sudah ada. Pakai nama lain.`,
      );
    db.prepare(
      'UPDATE billing_profiles SET name = ?, months = ?, days = ?, price = ? WHERE id = ?',
    ).run(b.name, b.months, b.days, b.price, id);
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'billing.profile_update',
      target: b.name,
      result: 'ok',
      meta: { months: b.months, days: b.days, price: b.price },
    });
    return { ok: true };
  });

  app.delete('/api/admin/billing/profiles/:id', { onRequest: requireAdmin }, async (req) => {
    const { id } = profileParams.parse(req.params);
    const p = db.prepare('SELECT name FROM billing_profiles WHERE id = ?').get(id) as
      { name: string } | undefined;
    if (!p) throw notFound('Paket');
    // Riwayat pembayaran menyimpan nama paket sendiri, jadi menghapus paket tidak mengubah riwayat.
    db.prepare('DELETE FROM billing_profiles WHERE id = ?').run(id);
    audit.record({
      userId: actor(req).id,
      ip: req.ip,
      action: 'billing.profile_delete',
      target: p.name,
      result: 'ok',
    });
    return { ok: true };
  });

  // --- admin: sewa per VM ---

  app.get('/api/admin/billing', { onRequest: requireAdmin }, async () => {
    const rows = db
      .prepare(
        `SELECT v.id AS vm_id, v.name AS vm_name, u.id AS owner_id, u.email AS owner_email,
                u.status AS owner_status, b.plan_label, b.started_at, b.monthly_price, b.paid_until,
                b.preview_mode, b.preview_extra_months, b.note, b.notified_stage, b.created_at, b.updated_at
         FROM vms v
         LEFT JOIN vm_access va ON va.vm_id = v.id
         LEFT JOIN users u ON u.id = va.user_id
         LEFT JOIN vm_billing b ON b.vm_id = v.id
         ORDER BY v.name`,
      )
      .all() as (Partial<BillingRow> & {
      vm_id: string;
      vm_name: string;
      owner_id: string | null;
      owner_email: string | null;
      owner_status: string | null;
    })[];
    const now = Date.now();
    return {
      items: rows.map((r) => ({
        vmId: r.vm_id,
        vmName: r.vm_name,
        ownerId: r.owner_id,
        ownerEmail: r.owner_email,
        ownerStatus: r.owner_status,
        ...(r.paid_until === undefined || r.paid_until === null
          ? { configured: false as const }
          : { ...toView(r as BillingRow, now), note: r.note ?? '' }),
      })),
    };
  });

  const detail = (vmId: string) => {
    const v = loadVm(vmId);
    const b = getBilling(db, vmId);
    const owner = vmOwner(db, vmId);
    return {
      vmId,
      vmName: v.name,
      ownerEmail: owner?.email ?? null,
      ...(b ? { ...toView(b), note: b.note } : { configured: false as const }),
      payments: payments(vmId).map(toPayment),
    };
  };

  app.get('/api/admin/billing/vms/:vmId', { onRequest: requireAdmin }, async (req) => {
    const { vmId } = vmParams.parse(req.params);
    return detail(vmId);
  });

  /** Ubah pengaturan sewa VM (biaya per bulan, kebijakan preview, catatan, tanggal mulai). Sewa harus sudah ada. */
  app.put('/api/admin/billing/vms/:vmId', { onRequest: requireAdmin }, async (req) => {
    const { vmId } = vmParams.parse(req.params);
    const body = z
      .object({
        startedAt: dateStr,
        monthlyPrice: price,
        previewMode: z.enum(['follow', 'permanent']),
        previewExtraMonths: z.number().int().min(0).max(120),
        note,
      })
      .parse(req.body);
    const v = loadVm(vmId);
    if (!getBilling(db, vmId))
      throw new AppError(
        409,
        'billing_missing',
        'VM ini belum punya sewa. Terapkan paket dulu (TRIAL, 1 BULAN, 2 BULAN, atau kustom).',
      );
    db.prepare(
      `UPDATE vm_billing SET started_at = ?, monthly_price = ?, preview_mode = ?, preview_extra_months = ?,
         note = ?, updated_at = ? WHERE vm_id = ?`,
    ).run(
      body.startedAt,
      body.monthlyPrice,
      body.previewMode,
      body.previewExtraMonths,
      body.note,
      Date.now(),
      vmId,
    );
    audit.record({
      userId: actor(req).id,
      vmId,
      ip: req.ip,
      action: 'billing.update',
      target: v.name,
      result: 'ok',
      meta: {
        monthlyPrice: body.monthlyPrice,
        previewMode: body.previewMode,
        previewExtraMonths: body.previewExtraMonths,
      },
    });
    return detail(vmId);
  });

  /**
   * Terapkan paket ke VM: pilih paket (profileId) atau isi kustom (months/days). Masa sewa diperpanjang dari akhir
   * masa sewa saat ini, atau dari hari ini bila sudah habis/belum ada. Dipakai untuk pembelian pertama maupun perpanjangan.
   */
  app.post(
    '/api/admin/billing/vms/:vmId/periods',
    { onRequest: requireAdmin },
    async (req, reply) => {
      const { vmId } = vmParams.parse(req.params);
      const body = z
        .object({
          profileId: z.number().int().positive().optional(),
          months: monthsN.default(0),
          days: daysN.default(0),
          amount: price.optional(),
          paidAt: dateStr.optional(),
          note,
          // Hanya dipakai saat sewa VM dibuat pertama kali:
          monthlyPrice: price.optional(),
          previewMode: z.enum(['follow', 'permanent']).optional(),
          previewExtraMonths: z.number().int().min(0).max(120).optional(),
        })
        .parse(req.body);
      const v = loadVm(vmId);

      let label = 'Kustom';
      let months = body.months;
      let days = body.days;
      let defaultAmount: number | null = null;
      if (body.profileId !== undefined) {
        const p = db.prepare('SELECT * FROM billing_profiles WHERE id = ?').get(body.profileId) as
          ProfileRow | undefined;
        if (!p)
          throw new AppError(
            404,
            'not_found',
            'Paket tidak ditemukan. Muat ulang halaman lalu pilih paket lagi.',
          );
        label = p.name;
        months = p.months;
        days = p.days;
        defaultAmount = p.price;
      }
      if (!duration({ months, days }))
        throw new AppError(400, 'invalid_duration', 'Isi lama paket: minimal 1 bulan atau 1 hari.');

      const now = Date.now();
      const cur = getBilling(db, vmId);
      const from = Math.max(cur?.paid_until ?? 0, now);
      const to = addPeriod(from, months, days);
      const monthly = cur?.monthly_price ?? body.monthlyPrice ?? 0;
      const amount = body.amount ?? defaultAmount ?? monthly * months;
      const id = randomUUID();
      db.transaction(() => {
        if (!cur) {
          db.prepare(
            `INSERT INTO vm_billing (vm_id, plan_label, started_at, monthly_price, paid_until, preview_mode,
             preview_extra_months, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
          ).run(
            vmId,
            label,
            now,
            monthly,
            to,
            body.previewMode ?? 'follow',
            body.previewExtraMonths ?? 0,
            now,
            now,
          );
        } else {
          db.prepare(
            'UPDATE vm_billing SET paid_until = ?, plan_label = ?, notified_stage = 0, updated_at = ? WHERE vm_id = ?',
          ).run(to, label, now, vmId);
        }
        db.prepare(
          `INSERT INTO vm_billing_payments (id, vm_id, paid_at, label, months, days, amount, period_from, period_to, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          vmId,
          body.paidAt ?? now,
          label,
          months,
          days,
          amount,
          from,
          to,
          body.note,
          actor(req).id,
          now,
        );
      })();
      audit.record({
        userId: actor(req).id,
        vmId,
        ip: req.ip,
        action: 'billing.period',
        target: v.name,
        result: 'ok',
        meta: { label, months, days, amount },
      });
      const owner = vmOwner(db, vmId);
      if (owner) {
        notify(
          db,
          owner.id,
          'billing_paid',
          `Sewa VM ${v.name} diperpanjang`,
          `Paket ${label} (${durationText(months, days)}) diterapkan. Sewa VM ${v.name} berlaku sampai ${new Date(to).toISOString().slice(0, 10)}.`,
        );
      }
      reply.code(201);
      return detail(vmId);
    },
  );

  /** Batalkan pembayaran/paket TERAKHIR (salah catat): masa sewa kembali ke sebelum itu. */
  app.delete(
    '/api/admin/billing/vms/:vmId/payments/:paymentId',
    { onRequest: requireAdmin },
    async (req) => {
      const { vmId, paymentId } = paymentParams.parse(req.params);
      const v = loadVm(vmId);
      const last = db
        .prepare(
          'SELECT * FROM vm_billing_payments WHERE vm_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        )
        .get(vmId) as PaymentRow | undefined;
      if (!last || last.id !== paymentId) {
        throw new AppError(
          409,
          'not_last_payment',
          'Hanya pembayaran terakhir yang bisa dibatalkan. Batalkan yang lebih baru dulu, atau terapkan paket baru sebagai koreksi.',
        );
      }
      db.transaction(() => {
        db.prepare('DELETE FROM vm_billing_payments WHERE id = ?').run(paymentId);
        db.prepare(
          'UPDATE vm_billing SET paid_until = ?, notified_stage = 0, updated_at = ? WHERE vm_id = ?',
        ).run(last.period_from, Date.now(), vmId);
      })();
      audit.record({
        userId: actor(req).id,
        vmId,
        ip: req.ip,
        action: 'billing.payment_void',
        target: v.name,
        result: 'ok',
        meta: { label: last.label, amount: last.amount },
      });
      // Bila periode dibatalkan membuat sewa langsung habis, putuskan terminal client sekarang juga.
      sweepBilling(ctx);
      return detail(vmId);
    },
  );
}
