import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '../config.js';

/**
 * AES-256-GCM for secrets that must be readable again (Telegram 2FA for the admin panel).
 * Key is derived from JWT_SECRET so production already has one without a new env var.
 */
function key() {
  return createHash('sha256').update(`vibe:tg-2fa:${env.JWT_SECRET}`).digest();
}

/** Opaque string for the database. Empty input stays null. */
export function sealSecret(plain: string | null | undefined): string | null {
  const text = plain?.trim() ?? '';
  if (!text) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${body.toString('base64url')}`;
}

/** Returns null when the value is missing or cannot be opened with the current key. */
export function openSecret(sealed: string | null | undefined): string | null {
  if (!sealed?.startsWith('v1.')) return null;
  const [, ivB64, tagB64, bodyB64] = sealed.split('.');
  if (!ivB64 || !tagB64 || !bodyB64) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(bodyB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
