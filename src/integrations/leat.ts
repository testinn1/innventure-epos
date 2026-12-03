import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';

/**
 * Leat (formerly Piggy), API v3 "OAuth clients" routes, with a Personal Access Token made in
 * the Leat Business Dashboard (Apps > Integrations > Personal Access Tokens), sent as
 * "Authorization: Bearer <token>". Responses are { data, meta }.
 *
 *   GET  /api/v3/oauth/clients/contact-identifiers/find?contact_identifier_value=   card or QR → contact
 *   GET  /api/v3/oauth/clients/contacts/find-one-by?email=
 *   GET  /api/v3/oauth/clients/contacts/{uuid}                     credit_balance, prepaid_balance
 *   GET  /api/v3/oauth/clients/rewards?contact_uuid=&shop_uuid=
 *   POST /api/v3/oauth/clients/reward-receptions                   { contact_uuid, reward_uuid, shop_uuid }
 *   POST /api/v3/oauth/clients/reward-receptions/{uuid}/reverse
 *   POST /api/v3/oauth/clients/credit-receptions                   { contact_uuid, shop_uuid, unit_value, pos_transaction_id }
 *   POST /api/v3/oauth/clients/credit-receptions/{uuid}/reverse
 *   GET  /api/v3/oauth/clients/vouchers/find?code=
 *   POST /api/v3/oauth/clients/vouchers/{uuid}/lock                → { release_key }
 *   POST /api/v3/oauth/clients/vouchers/{uuid}/release             { release_key }
 *   POST /api/v3/oauth/clients/vouchers/redeem                     { code, contact_uuid?, release_key? }
 *   GET  /api/v3/oauth/clients/giftcards/find-one-by?hash=
 *   POST /api/v3/oauth/clients/giftcard-transactions               { shop_uuid, giftcard_uuid, amount_in_cents } (negative spends)
 *   POST /api/v3/oauth/clients/prepaid-transactions                { contact_uuid, shop_uuid, amount_in_cents } (negative spends)
 *   GET  /api/v3/oauth/clients/shops, /rewards, /promotions
 */
export interface LeatSettings { baseUrl: string; token: string; timeoutMs?: number }

export interface LeatContact { uuid: string; email: string | null; credits: number; prepaidPence: number }
export interface LeatReward { uuid: string; title: string; requiredCredits: number; active: boolean }
export interface LeatVoucher { uuid: string; code: string; name: string; status: string; redeemed: boolean; promotionUuid: string | null; contactUuid: string | null; expires: string | null }
export interface LeatGiftcard { uuid: string; hash: string; balancePence: number; active: boolean; expires: string | null }

export interface Leat {
  findContactByIdentifier(value: string): Promise<LeatContact | null>;
  findContactByEmail(email: string): Promise<LeatContact | null>;
  contact(uuid: string): Promise<LeatContact>;
  rewards(contactUuid?: string, shopUuid?: string): Promise<LeatReward[]>;
  rewardReception(contactUuid: string, rewardUuid: string, shopUuid: string): Promise<string>;
  reverseRewardReception(uuid: string): Promise<void>;
  creditReception(contactUuid: string, shopUuid: string, unitValue: number, posTransactionId: string): Promise<{ uuid: string; credits: number | null }>;
  reverseCreditReception(uuid: string): Promise<void>;
  findVoucher(code: string): Promise<LeatVoucher | null>;
  lockVoucher(uuid: string): Promise<string>;
  releaseVoucher(uuid: string, releaseKey: string): Promise<void>;
  redeemVoucher(code: string, contactUuid: string | null, releaseKey: string | null): Promise<void>;
  findGiftcard(hash: string): Promise<LeatGiftcard | null>;
  giftcardTransaction(shopUuid: string, giftcardUuid: string, amountPence: number): Promise<string>;
  prepaidTransaction(contactUuid: string, shopUuid: string, amountPence: number): Promise<string>;
  shops(): Promise<{ uuid: string; name: string }[]>;
  promotions(): Promise<{ uuid: string; name: string }[]>;
}

export class LeatError extends Error {
  /** unknown = we could not tell whether Leat did it (timeout, connection lost). */
  constructor(message: string, readonly status?: number, readonly unknown = false) { super(message); }
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : v == null ? null : String(v).slice(0, max));
const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : 0);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOf = (v: unknown) => { const s = str(v, 40); if (!s || !UUID.test(s)) throw new LeatError('Leat sent back something unexpected'); return s.toLowerCase(); };

/** Leat sends balances as plain numbers or as { balance }. */
const balance = (v: unknown) => (v && typeof v === 'object' ? num((v as { balance?: unknown }).balance) : num(v));

export function makeLeat(s: LeatSettings): Leat {
  const base = s.baseUrl.replace(/\/+$/, '') + '/api/v3/oauth/clients';
  const timeout = s.timeoutMs ?? 15_000;

  async function call(method: 'GET' | 'POST' | 'PUT', path: string, params: Record<string, string | number | null | undefined> = {}): Promise<unknown> {
    const clean = Object.entries(params).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)] as [string, string]);
    const qs = method === 'GET' && clean.length ? `?${new URLSearchParams(clean)}` : '';
    let res: Response;
    try {
      res = await fetch(`${base}${path}${qs}`, {
        method,
        headers: {
          authorization: `Bearer ${s.token}`, accept: 'application/json',
          ...(method !== 'GET' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: method !== 'GET' ? new URLSearchParams(clean).toString() : undefined,
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
    } catch {
      // A GET that failed changed nothing; a POST may or may not have reached Leat.
      throw new LeatError('Could not reach Leat', undefined, method !== 'GET');
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new LeatError('Leat refused the API token (check it in Railway)', res.status);
    if (res.status === 404) return null;
    let j: { data?: unknown; message?: unknown } | null = null;
    try { j = text ? JSON.parse(text) : null; } catch { /* below */ }
    if (!res.ok) {
      const msg = str(j?.message, 160) ?? `Leat said no (${res.status})`;
      throw new LeatError(msg, res.status, res.status >= 500);
    }
    if (!j || !('data' in j)) throw new LeatError('Leat sent back something unexpected');
    return j.data;
  }

  const contactOf = (d: unknown): LeatContact | null => {
    if (!d || typeof d !== 'object') return null;
    const c = d as Record<string, unknown>;
    return { uuid: uuidOf(c.uuid), email: str(c.email, 120), credits: balance(c.credit_balance), prepaidPence: balance(c.prepaid_balance) };
  };
  const list = (d: unknown) => (Array.isArray(d) ? d : []) as Record<string, unknown>[];

  return {
    async findContactByIdentifier(value) {
      const d = await call('GET', '/contact-identifiers/find', { contact_identifier_value: value }) as Record<string, unknown> | null;
      const contact = d?.contact as Record<string, unknown> | undefined;
      return contact?.uuid ? this.contact(uuidOf(contact.uuid)) : null;
    },
    async findContactByEmail(email) {
      const d = await call('GET', '/contacts/find-one-by', { email });
      return d ? this.contact(uuidOf((d as { uuid?: unknown }).uuid)) : null;
    },
    async contact(uuid) {
      const c = contactOf(await call('GET', `/contacts/${uuid}`));
      if (!c) throw new LeatError('Leat does not know that customer', 404);
      return c;
    },
    async rewards(contactUuid, shopUuid) {
      return list(await call('GET', '/rewards', { contact_uuid: contactUuid, shop_uuid: shopUuid })).flatMap((r) => {
        try { return [{ uuid: uuidOf(r.uuid), title: str(r.title, 120) ?? 'Reward', requiredCredits: num(r.required_credits), active: r.active !== false }]; } catch { return []; }
      });
    },
    async rewardReception(contactUuid, rewardUuid, shopUuid) {
      const d = await call('POST', '/reward-receptions', { contact_uuid: contactUuid, reward_uuid: rewardUuid, shop_uuid: shopUuid }) as Record<string, unknown> | null;
      return uuidOf(d?.uuid);
    },
    async reverseRewardReception(uuid) { await call('POST', `/reward-receptions/${uuid}/reverse`); },
    async creditReception(contactUuid, shopUuid, unitValue, posTransactionId) {
      const d = await call('POST', '/credit-receptions', {
        contact_uuid: contactUuid, shop_uuid: shopUuid, unit_value: unitValue.toFixed(2), pos_transaction_id: posTransactionId,
      }) as Record<string, unknown> | null;
      return { uuid: uuidOf(d?.uuid), credits: d?.credits == null ? null : Math.round(num(d.credits)) };
    },
    async reverseCreditReception(uuid) { await call('POST', `/credit-receptions/${uuid}/reverse`); },
    async findVoucher(code) {
      const v = await call('GET', '/vouchers/find', { code }) as Record<string, unknown> | null;
      if (!v) return null;
      const p = v.promotion as Record<string, unknown> | null | undefined;
      const c = v.contact as Record<string, unknown> | null | undefined;
      return {
        uuid: uuidOf(v.uuid), code: str(v.code, 64) ?? code, name: str(v.name, 120) ?? str(p?.name, 120) ?? 'Voucher',
        status: str(v.status, 40) ?? '', redeemed: v.is_redeemed === true,
        promotionUuid: p?.uuid ? uuidOf(p.uuid) : null, contactUuid: c?.uuid ? uuidOf(c.uuid) : null,
        expires: str(v.expiration_date, 40),
      };
    },
    async lockVoucher(uuid) {
      const d = await call('POST', `/vouchers/${uuid}/lock`) as Record<string, unknown> | null;
      const lock = (d?.lock ?? d) as Record<string, unknown> | null;
      const key = str(lock?.release_key, 200);
      if (!key) throw new LeatError('Leat did not lock the voucher');
      return key;
    },
    async releaseVoucher(uuid, releaseKey) { await call('POST', `/vouchers/${uuid}/release`, { release_key: releaseKey }); },
    async redeemVoucher(code, contactUuid, releaseKey) {
      await call('POST', '/vouchers/redeem', { code, contact_uuid: contactUuid, release_key: releaseKey });
    },
    async findGiftcard(hash) {
      const g = await call('GET', '/giftcards/find-one-by', { hash }) as Record<string, unknown> | null;
      if (!g) return null;
      return { uuid: uuidOf(g.uuid), hash: str(g.hash, 64) ?? hash, balancePence: Math.round(num(g.amount_in_cents)), active: g.active !== false, expires: str(g.expiration_date, 40) };
    },
    async giftcardTransaction(shopUuid, giftcardUuid, amountPence) {
      const d = await call('POST', '/giftcard-transactions', { shop_uuid: shopUuid, giftcard_uuid: giftcardUuid, amount_in_cents: amountPence }) as Record<string, unknown> | null;
      return uuidOf(d?.uuid);
    },
    async prepaidTransaction(contactUuid, shopUuid, amountPence) {
      const d = await call('POST', '/prepaid-transactions', { contact_uuid: contactUuid, shop_uuid: shopUuid, amount_in_cents: amountPence }) as Record<string, unknown> | null;
      return uuidOf(d?.uuid);
    },
    async shops() {
      return list(await call('GET', '/shops')).flatMap((x) => { try { return [{ uuid: uuidOf(x.uuid), name: str(x.name, 120) ?? '' }]; } catch { return []; } });
    },
    async promotions() {
      return list(await call('GET', '/promotions')).flatMap((x) => { try { return [{ uuid: uuidOf(x.uuid), name: str(x.name, 120) ?? '' }]; } catch { return []; } });
    },
  };
}

const BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240];

interface Job {
  id: string; kind: string; attempts: number; order_id: string; shop_uuid: string | null; contact_uuid: string | null; spend_pence: number;
  claim_kind: string | null; leat_uuid: string | null; code: string | null; release_key: string | null; reception_uuid: string | null;
  current_reception: string | null; current_value: string | null;
}

/** Sends waiting points, voucher redemptions and reversals to Leat, in order per bill. */
export async function sendLeatJobs(pool: pg.Pool, leat: Leat, log?: FastifyBaseLogger, limit = 50) {
  const due = (await pool.query<Job>(`select * from leat_jobs_due($1)`, [limit])).rows;
  const blocked = new Set<string>();
  let sent = 0;
  for (const j of due) {
    if (blocked.has(j.order_id)) continue;
    try {
      let result: Record<string, unknown> = {};
      if (j.kind === 'credit' || j.kind === 'credit_adjust') {
        if (!j.shop_uuid) { await pool.query(`select leat_job_wait($1, $2)`, [j.id, 'Site is not linked to a Leat shop yet']); blocked.add(j.order_id); continue; }
        const value = Math.round(j.spend_pence) / 100;
        // An adjustment takes back the points given so far and gives them again on what is left.
        if (j.kind === 'credit_adjust' && j.current_reception) {
          await leat.reverseCreditReception(j.current_reception);
          await pool.query(`select leat_reception_reversed($1)`, [j.order_id]);
        }
        if (value > 0 && j.contact_uuid) {
          const r = await leat.creditReception(j.contact_uuid, j.shop_uuid, value, j.order_id);
          result = { reception_uuid: r.uuid, unit_value: value, credits: r.credits };
        } else {
          result = { reception_uuid: null, unit_value: 0, credits: 0 };
        }
      } else if (j.kind === 'voucher_redeem') {
        await leat.redeemVoucher(j.code!, j.contact_uuid, j.release_key);
      } else if (j.kind === 'voucher_release') {
        if (j.release_key) await leat.releaseVoucher(j.leat_uuid!, j.release_key);
      } else if (j.kind === 'reward_reverse') {
        if (j.reception_uuid) await leat.reverseRewardReception(j.reception_uuid);
      }
      await pool.query(`select leat_job_result($1, true, null, $2, 0)`, [j.id, result]);
      sent++;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      await pool.query(`select leat_job_result($1, false, $2, null, $3)`, [j.id, msg, BACKOFF_MIN[Math.min(j.attempts, BACKOFF_MIN.length - 1)]]);
      blocked.add(j.order_id);
      log?.warn({ job: j.id, kind: j.kind, err: msg }, 'Leat job not sent');
      if (err instanceof LeatError && (err.status === 401 || (err.status === undefined && !err.unknown))) break;
    }
  }
  return sent;
}
