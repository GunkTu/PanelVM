import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.js';
import { AppError, forbidden } from '../errors.js';
import { loadMaintenance } from '../modules/maintenance/service.js';
import { notify } from '../modules/notifications/service.js';
import {
  exchangeCode,
  FLOW_MS,
  GOOGLE_CALLBACK_PATH,
  googleConfig,
  GoogleError,
  GoogleFlows,
  type FlowTarget,
  type GoogleConfig,
  type GoogleIdentity,
} from './google.js';
import { verifyPassword } from './passwords.js';
import {
  actor,
  GOOGLE_LOGIN_PATH,
  requireActive,
  requireAuthed,
  secureCookies,
  setSessionCookie,
} from './plugin.js';
import { getUserByGoogleSub, getUserById, linkGoogle, unlinkGoogle } from './users.js';

/** Login yang lebih baru dari ini boleh menyambungkan Google tanpa mengetik password lagi. */
export const FRESH_LOGIN_MS = 10 * 60 * 1000;

const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });

const callbackQuery = z.object({
  state: z.string().min(1).max(200),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
});

/** Kode hasil yang diterjemahkan halaman web menjadi pesan. Tidak ada teks dari Google yang diteruskan. */
export type GoogleResult =
  | 'linked'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'unreachable'
  | 'misconfigured'
  | 'unlinked'
  | 'rejected'
  | 'in_use'
  | 'no_2fa'
  | 'maintenance';

const sameText = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function googleRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, audit, sessions } = ctx;
  const config = googleConfig(ctx.env);
  const flows = new GoogleFlows();
  // Cookie sesi bersifat SameSite=Strict sehingga tidak ikut saat browser kembali dari google.com. Cookie
  // pengikat ini (Lax, berumur pendek) memastikan proses diselesaikan oleh browser yang memulainya.
  const flowCookie = secureCookies(ctx) ? '__Host-goauth' : 'goauth';
  const flowCookieOpts = {
    httpOnly: true,
    secure: secureCookies(ctx),
    sameSite: 'lax',
    path: '/',
  } as const;

  function enabled(): GoogleConfig {
    if (!config) {
      throw new AppError(
        404,
        'google_disabled',
        'Login Google belum diaktifkan di panel ini. Masuk dengan email dan password.',
      );
    }
    return config;
  }

  function begin(reply: FastifyReply, cfg: GoogleConfig, target: FlowTarget) {
    const { state, url } = flows.start(cfg, target);
    reply.setCookie(flowCookie, state, { ...flowCookieOpts, maxAge: FLOW_MS / 1000 });
    return { url };
  }

  app.get('/api/auth/google/config', async () => ({ enabled: config !== null }));

  app.post(GOOGLE_LOGIN_PATH, { config: limit(10) }, async (_req, reply) =>
    begin(reply, enabled(), { mode: 'login' }),
  );

  app.post(
    '/api/auth/google/link',
    { config: limit(5), onRequest: requireActive },
    async (req, reply) => {
      const cfg = enabled();
      const user = actor(req);
      const { session } = requireAuthed(req);
      if (user.role !== 'client') {
        audit.record({
          userId: user.id,
          ip: req.ip,
          action: 'account.google_link',
          result: 'denied',
        });
        throw forbidden(
          'Akun admin tidak memakai login Google demi keamanan. Tetap masuk dengan email, password, dan authenticator.',
        );
      }
      const { password } = z
        .object({ password: z.string().max(256).optional() })
        .parse(req.body ?? {});
      if (Date.now() - session.created_at > FRESH_LOGIN_MS) {
        if (!password) {
          throw new AppError(
            403,
            'password_required',
            'Demi keamanan, masukkan password panel Anda untuk menyambungkan akun Google.',
          );
        }
        if (!(await verifyPassword(user.password_hash, password))) {
          audit.record({
            userId: user.id,
            ip: req.ip,
            action: 'account.google_link',
            result: 'fail',
          });
          throw new AppError(400, 'wrong_password', 'Password salah. Periksa lalu coba lagi.');
        }
      }
      return begin(reply, cfg, { mode: 'link', userId: user.id, sessionId: session.id });
    },
  );

  app.post(
    '/api/auth/google/unlink',
    { config: limit(5), onRequest: requireActive },
    async (req) => {
      const user = actor(req);
      if (unlinkGoogle(db, user.id)) {
        audit.record({
          userId: user.id,
          ip: req.ip,
          action: 'account.google_unlink',
          result: 'ok',
        });
      }
      return { ok: true };
    },
  );

  const back = (reply: FastifyReply, path: '/login' | '/account', result: GoogleResult) =>
    reply.redirect(`${path}?google=${result}`);

  function finishLink(
    req: FastifyRequest,
    reply: FastifyReply,
    target: Extract<FlowTarget, { mode: 'link' }>,
    identity: GoogleIdentity,
  ) {
    const user = getUserById(db, target.userId);
    // Sesi yang memulai harus masih hidup: logout, suspend, atau reset membatalkan penyambungan.
    if (
      !user ||
      user.status !== 'active' ||
      user.role !== 'client' ||
      !sessions.isLive(target.sessionId)
    ) {
      return back(reply, '/login', 'expired');
    }
    const owner = getUserByGoogleSub(db, identity.sub);
    if (owner && owner.id !== user.id) {
      audit.record({
        userId: user.id,
        ip: req.ip,
        action: 'account.google_link',
        result: 'fail',
        meta: { reason: 'in_use' },
      });
      return back(reply, '/account', 'in_use');
    }
    linkGoogle(db, user.id, identity.sub, identity.email);
    notify(
      db,
      user.id,
      'google_linked',
      'Akun Google tersambung',
      `Akun Google ${identity.email ?? ''} kini bisa dipakai untuk masuk. Bila itu bukan Anda, putuskan dari menu Akun Saya lalu ganti password.`,
    );
    audit.record({
      userId: user.id,
      ip: req.ip,
      action: 'account.google_link',
      target: identity.email,
      result: 'ok',
    });
    return back(reply, '/account', 'linked');
  }

  function finishGoogleLogin(req: FastifyRequest, reply: FastifyReply, identity: GoogleIdentity) {
    const user = getUserByGoogleSub(db, identity.sub);
    const refuse = (result: GoogleResult) => {
      audit.record({
        userId: user?.id,
        ip: req.ip,
        action: 'auth.google',
        result: 'fail',
        meta: { reason: result },
      });
      return back(reply, '/login', result);
    };
    // Tidak pernah membuat akun baru dari Google.
    if (!user) return refuse('unlinked');
    const locked = user.locked_until !== null && user.locked_until > Date.now();
    if (user.role !== 'client' || user.status !== 'active' || locked) return refuse('rejected');
    if (loadMaintenance(ctx).enabled) return refuse('maintenance');
    // Tanpa 2FA aktif, Google saja tidak boleh cukup untuk memasang authenticator baru.
    if (!user.totp_enabled) return refuse('no_2fa');

    // Google hanya menggantikan password: authenticator tetap wajib (tahap pending_2fa).
    const ua = (req.headers['user-agent'] as string | undefined) ?? null;
    const { token } = sessions.create(user.id, 'pending_2fa', req.ip, ua);
    audit.record({ userId: user.id, ip: req.ip, action: 'auth.google', result: 'ok' });
    setSessionCookie(ctx, reply, token);
    return reply.redirect('/login/2fa');
  }

  // logLevel 'warn': alamat callback memuat authorization code, jadi tidak boleh tercatat di log akses.
  app.get(GOOGLE_CALLBACK_PATH, { config: limit(10), logLevel: 'warn' }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const bound = req.cookies[flowCookie];
    reply.clearCookie(flowCookie, flowCookieOpts);
    const q = callbackQuery.safeParse(req.query);
    const flow =
      config && q.success && bound && sameText(bound, q.data.state)
        ? flows.take(q.data.state)
        : null;
    if (!config || !q.success || !flow) return back(reply, '/login', 'expired');

    const path = flow.mode === 'link' ? '/account' : '/login';
    if (q.data.error || !q.data.code) return back(reply, path, 'cancelled');

    let identity: GoogleIdentity;
    try {
      identity = await exchangeCode(config, q.data.code, flow);
    } catch (e) {
      if (!(e instanceof GoogleError)) throw e;
      req.log.warn(`login Google gagal: ${e.detail}`);
      audit.record({
        ip: req.ip,
        action: flow.mode === 'link' ? 'account.google_link' : 'auth.google',
        result: 'fail',
        meta: { reason: e.kind },
      });
      return back(reply, path, e.kind);
    }
    return flow.mode === 'link'
      ? finishLink(req, reply, flow, identity)
      : finishGoogleLogin(req, reply, identity);
  });
}
