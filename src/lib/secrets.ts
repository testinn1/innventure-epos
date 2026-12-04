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

/** A key for one site, derived from a company-wide one (see src/sync/master.ts). */
export function siteKeyOf(pepperBase64: string, siteCode: string, purpose: 'pin' | 'device'): string {
  return createHmac('sha256', Buffer.from(pepperBase64, 'base64')).update(`site:${purpose}:${siteCode}`).digest('base64');
}

/**
 * Records a staff member's PIN for each site server they work at, hashed with that site's key.
 * Called wherever the cloud sees the PIN itself (set, reset, used), so site servers can check it offline.
 */
export async function storeSitePins(c: { query: (sql: string, params: unknown[]) => Promise<unknown> }, pinPepper: string, staffId: number, pin: string) {
  const res = await c.query(`select ss.site_id, s.code from staff_site ss join site s on s.id = ss.site_id where ss.staff_id = $1`, [staffId]) as { rows: { site_id: number; code: string }[] };
  if (!res.rows.length) return;
  await c.query(`select store_site_pins($1, $2, $3::smallint[], $4::bytea[])`, [staffId, keyedHash(pinPepper, pin),
    res.rows.map((r) => r.site_id), res.rows.map((r) => keyedHash(siteKeyOf(pinPepper, r.code, 'pin'), pin))]);
}
