import type { Client as SshClient } from 'ssh2';
import type { Ctx } from '../../context.js';
import type { Db } from '../../db/index.js';
import { AppError } from '../../errors.js';
import { generateKeyPair, HostKeyError, openSsh, type SshTarget } from '../../ssh/connect.js';

export const awsKeyContext = (id: number): string => `aws.key:${id}`;

export interface AwsRow {
  id: number;
  host: string;
  port: number;
  username: string;
  ssh_private_key_enc: string;
  ssh_public_key: string;
  host_key_fingerprint: string | null;
  created_at: number;
  last_ok_at: number | null;
}

/** IP (v4/v6) atau nama host. Tidak boleh diawali "-" dan tanpa spasi atau karakter kontrol. */
export const HOST_RE = /^(?!-)[A-Za-z0-9.:-]{1,253}$/;
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Buat pasangan kunci ed25519 khusus panel->AWS. Kunci privat langsung dienkripsi (AAD terikat id baris). */
export function encryptedKeyPair(ctx: Ctx): { enc: string; publicKey: string } {
  const kp = generateKeyPair('panelvm-aws');
  return { enc: ctx.box.encrypt(kp.privateKey, awsKeyContext(1)), publicKey: kp.publicKey };
}

export function loadTarget(db: Db): AwsRow | undefined {
  return db.prepare('SELECT * FROM aws_target WHERE id = 1').get() as AwsRow | undefined;
}

/** Bentuk untuk browser. Kunci privat TIDAK PERNAH disertakan. */
export const toPublicTarget = (r: AwsRow | undefined) =>
  r
    ? {
        configured: true as const,
        host: r.host,
        port: r.port,
        username: r.username,
        publicKey: r.ssh_public_key,
        hostKeyFingerprint: r.host_key_fingerprint,
        hostKeyApproved: r.host_key_fingerprint !== null,
        createdAt: r.created_at,
        lastOkAt: r.last_ok_at,
      }
    : { configured: false as const };

export function sshTargetOf(ctx: Ctx, r: AwsRow): SshTarget {
  return {
    host: r.host,
    port: r.port,
    username: r.username,
    privateKey: ctx.box.decrypt(r.ssh_private_key_enc, awsKeyContext(r.id)),
    expectedFingerprint: r.host_key_fingerprint,
  };
}

export const notConfigured = (): AppError =>
  new AppError(
    409,
    'aws_not_configured',
    'Koneksi ke server AWS belum diatur. Buka Admin > Server AWS, isi alamat (IP Tailscale), buat kunci, pasang public key di AWS, lalu setujui fingerprint-nya.',
  );

/** Ganti pesan galat SSH generik (yang menyebut "VM") dengan pesan yang tepat untuk server AWS. */
export function awsConnError(e: unknown, host: string, username: string): unknown {
  if (e instanceof HostKeyError)
    return new AppError(
      409,
      e.code,
      e.code === 'host_key_changed'
        ? 'Host key server AWS berubah dari yang disetujui. Ini bisa berarti server dibangun ulang atau ada pihak yang menyamar. Periksa server AWS, lalu setujui ulang fingerprint di Admin > Server AWS bila memang sah.'
        : 'Host key server AWS belum disetujui. Buka Admin > Server AWS, pindai host key, cocokkan fingerprint-nya dengan yang ada di server AWS, lalu setujui.',
    );
  if (!(e instanceof AppError)) return e;
  switch (e.code) {
    case 'ssh_auth_failed':
      return new AppError(
        502,
        e.code,
        `Server AWS menolak kunci SSH panel untuk user "${username}". Pasang public key dari Admin > Server AWS di authorized_keys server AWS, lalu coba lagi.`,
      );
    case 'ssh_timeout':
    case 'ssh_refused':
    case 'ssh_dns':
      return new AppError(
        502,
        e.code,
        `Panel tidak bisa menjangkau server AWS di ${host}. Pastikan server AWS menyala, dan VM panel serta server AWS tersambung di Tailscale yang sama, lalu coba lagi.`,
      );
    default:
      return e;
  }
}

/** Buka koneksi SSH ke AWS dengan verifikasi host key yang ketat (ditolak bila belum disetujui atau berubah). */
export async function openAws(ctx: Ctx): Promise<SshClient> {
  const row = loadTarget(ctx.db);
  if (!row) throw notConfigured();
  try {
    return await openSsh(sshTargetOf(ctx, row), (e) =>
      ctx.log?.warn({ err: e.message }, 'ssh aws error'),
    );
  } catch (e) {
    throw awsConnError(e, row.host, row.username);
  }
}
