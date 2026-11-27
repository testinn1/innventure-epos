import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** HMAC-SHA256 of a value under a server-held pepper. Used for PINs and device tokens. */
export function keyedHash(pepperBase64: string, value: string): Buffer {
  return createHmac('sha256', Buffer.from(pepperBase64, 'base64')).update(value, 'utf8').digest();
}

/** A URL-safe random secret with 256 bits of entropy. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Eight-character enrolment code without look-alike characters (no 0/O, 1/I/L). */
export function enrolmentCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const out: string[] = [];
  // Rejection sampling keeps every character equally likely.
  while (out.length < 8) {
    for (const b of randomBytes(16)) {
      if (b < 248 && out.length < 8) out.push(alphabet[b % alphabet.length]!);
    }
  }
  return out.join('');
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export const PIN_PATTERN = /^\d{4,8}$/;
