import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Env } from '../config/env.js';

/**
 * Login Google (OpenID Connect, alur authorization code di sisi server, tanpa library tambahan).
 * Alamat dan aturan klaim mengikuti dokumentasi resmi Google Identity "OpenID Connect".
 */
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const TOKEN_TIMEOUT_MS = 10_000;
const MAX_FLOWS = 500;

export const GOOGLE_CALLBACK_PATH = '/api/auth/google/callback';
export const FLOW_MS = 10 * 60 * 1000;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function googleConfig(env: Env): GoogleConfig | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  return {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: new URL(GOOGLE_CALLBACK_PATH, env.APP_ORIGIN).href,
  };
}

export type FlowTarget = { mode: 'login' } | { mode: 'link'; userId: string; sessionId: string };
export type Flow = FlowTarget & { nonce: string; verifier: string; expiresAt: number };

const random = () => randomBytes(32).toString('base64url');

/** Proses OAuth yang sedang berjalan (di memori; hilang saat panel restart, pengguna cukup mengulang). */
export class GoogleFlows {
  private readonly flows = new Map<string, Flow>();

  start(config: GoogleConfig, target: FlowTarget): { state: string; url: string } {
    const now = Date.now();
    for (const [k, f] of this.flows) if (f.expiresAt <= now) this.flows.delete(k);
    while (this.flows.size >= MAX_FLOWS) this.flows.delete(this.flows.keys().next().value!);

    const state = random();
    const flow: Flow = { ...target, nonce: random(), verifier: random(), expiresAt: now + FLOW_MS };
    this.flows.set(state, flow);
    const query = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce: flow.nonce,
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return { state, url: `${AUTH_URL}?${query.toString()}` };
  }

  /** Sekali pakai. */
  take(state: string): Flow | null {
    const flow = this.flows.get(state);
    if (!flow) return null;
    this.flows.delete(state);
    return flow.expiresAt > Date.now() ? flow : null;
  }
}

export type GoogleFailure = 'unreachable' | 'misconfigured' | 'failed';

export class GoogleError extends Error {
  constructor(
    public readonly kind: GoogleFailure,
    /** Untuk log server saja; tidak boleh memuat kode, token, atau secret. */
    public readonly detail: string,
  ) {
    super(detail);
  }
}

const claimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  exp: z.number(),
  nonce: z.string(),
  sub: z.string().min(1).max(255),
  email: z.string().max(320).optional(),
});

export interface GoogleIdentity {
  sub: string;
  email: string | null;
}

/**
 * Tukar authorization code dengan ID token. Token diterima langsung dari server Google lewat HTTPS dengan
 * client secret, jadi (menurut dokumentasi Google) keasliannya terjamin oleh jalur itu; klaim tetap diperiksa.
 * ID token tidak diteruskan ke mana pun dan tidak disimpan.
 */
export async function exchangeCode(
  config: GoogleConfig,
  code: string,
  flow: Flow,
): Promise<GoogleIdentity> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: flow.verifier,
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name;
    throw new GoogleError('unreachable', `tidak bisa menghubungi Google (${cause})`);
  }
  const body = (await res.json().catch(() => null)) as {
    id_token?: unknown;
    error?: unknown;
  } | null;
  if (!res.ok) {
    const error = typeof body?.error === 'string' ? body.error.slice(0, 60) : 'tanpa keterangan';
    const kind = error === 'invalid_client' ? 'misconfigured' : 'failed';
    throw new GoogleError(kind, `Google menolak penukaran kode: HTTP ${res.status} ${error}`);
  }

  let payload: unknown = null;
  if (typeof body?.id_token === 'string') {
    try {
      const part = body.id_token.split('.')[1] ?? '';
      payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    } catch {
      payload = null;
    }
  }
  const claims = claimsSchema.safeParse(payload);
  if (!claims.success) throw new GoogleError('failed', 'ID token tidak terbaca');
  const c = claims.data;
  if (!ISSUERS.includes(c.iss)) throw new GoogleError('failed', 'penerbit ID token salah');
  if (c.aud !== config.clientId) throw new GoogleError('failed', 'ID token untuk aplikasi lain');
  if (c.exp * 1000 <= Date.now()) throw new GoogleError('failed', 'ID token kedaluwarsa');
  if (c.nonce !== flow.nonce) throw new GoogleError('failed', 'nonce tidak cocok');
  return { sub: c.sub, email: c.email ?? null };
}
