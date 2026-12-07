// Site server side: Dojo, Leat and email receipts through the cloud (see routes/proxy.ts). They
// look exactly like the direct clients to the rest of the code, so card payments, holds, Leat
// and receipts work the same way on a site server as in the cloud, without the keys on site.
import type { Config } from '../config.js';
import { HttpError } from '../lib/errors.js';
import type { Mailer } from '../lib/mailer.js';
import type { Dojo } from '../payments/dojo.js';
import { LeatError, type Leat } from '../integrations/leat.js';
import type { Link } from './link.js';

type Fetch = typeof fetch;

function caller(cfg: Config, link: Link, f: Fetch) {
  return async (path: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: Record<string, unknown> | unknown[] | null }> => {
    let res: Response;
    try {
      res = await f(new URL(path, cfg.CLOUD_URL), {
        method: 'POST',
        headers: { 'x-device-token': cfg.CLOUD_DEVICE_TOKEN!, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
    } catch {
      link.failed();
      throw new HttpError(503, 'offline', 'The internet is down at the moment, so this cannot be done. It comes back on by itself when the line returns.');
    }
    if (res.status >= 500 && res.status !== 502 && res.status !== 503) link.failed(); else link.ok();
    const text = await res.text();
    let json: Record<string, unknown> | unknown[] | null = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  };
}

const fail = (status: number, json: unknown): never => {
  const j = (json ?? {}) as { error?: unknown; message?: unknown };
  throw new HttpError(status >= 400 ? status : 502, typeof j.error === 'string' ? j.error.slice(0, 40) : 'cloud_error',
    typeof j.message === 'string' ? j.message.slice(0, 300) : 'The cloud could not do that');
};

export function makeCloudDojo(cfg: Config, link: Link, f: Fetch = fetch): Dojo {
  const call = caller(cfg, link, f);
  const op = async (name: string, ...args: unknown[]) => {
    const r = await call('/v1/proxy/dojo', { op: name, args }, 25_000);
    if (r.status !== 200) fail(r.status, r.json);
    return (r.json as { result?: unknown } | null)?.result as never;
  };
  return {
    createIntent: (p) => op('createIntent', p),
    setAmount: async (id, pence) => { await op('setAmount', id, pence); },
    capture: (id, pence, key) => op('capture', id, pence, key),
    reverse: async (id, key) => { await op('reverse', id, key); },
    getIntent: (id) => op('getIntent', id),
    startSession: (t, id) => op('startSession', t, id),
    getSession: (id) => op('getSession', id),
    cancelSession: async (id) => { await op('cancelSession', id); },
    signature: async (id, ok) => { await op('signature', id, ok); },
    refund: (id, pence, key, reason) => op('refund', id, pence, key, reason),
    terminals: () => op('terminals'),
  };
}

export function makeCloudLeat(cfg: Config, link: Link, f: Fetch = fetch): Leat {
  const call = caller(cfg, link, f);
  const op = async (name: string, ...args: unknown[]) => {
    let r;
    try { r = await call('/v1/proxy/leat', { op: name, args: args.map((a) => (a === undefined ? null : a)) }, 25_000); }
    catch (e) { throw new LeatError(e instanceof Error ? e.message : 'Could not reach Leat', undefined, true); }
    if (r.status === 200) return (r.json as { result?: unknown } | null)?.result as never;
    const j = (r.json ?? {}) as { error?: string; message?: string; status?: number | null; unknown?: boolean };
    if (j.error === 'leat') throw new LeatError(j.message ?? 'Leat refused', j.status ?? undefined, !!j.unknown);
    return fail(r.status, r.json);
  };
  return {
    findContactByIdentifier: (v) => op('findContactByIdentifier', v),
    findContactByEmail: (v) => op('findContactByEmail', v),
    contact: (u) => op('contact', u),
    rewards: (c, s) => op('rewards', c, s),
    rewardReception: (c, r, s) => op('rewardReception', c, r, s),
    reverseRewardReception: async (u) => { await op('reverseRewardReception', u); },
    creditReception: (c, s, v, t) => op('creditReception', c, s, v, t),
    reverseCreditReception: async (u) => { await op('reverseCreditReception', u); },
    findVoucher: (code) => op('findVoucher', code),
    lockVoucher: (u) => op('lockVoucher', u),
    releaseVoucher: async (u, k) => { await op('releaseVoucher', u, k); },
    redeemVoucher: async (code, c, k) => { await op('redeemVoucher', code, c, k); },
    findGiftcard: (h) => op('findGiftcard', h),
    giftcardTransaction: (s, g, p) => op('giftcardTransaction', s, g, p),
    prepaidTransaction: (c, s, p) => op('prepaidTransaction', c, s, p),
    shops: async () => { throw new LeatError('Leat shops are set up in Home Office'); },
    promotions: async () => { throw new LeatError('Leat promotions are set up in Home Office'); },
  };
}

/**
 * Email receipts from a site server: the bill is sent up first, then the cloud builds the
 * receipt from its own copy and sends it.
 */
export function makeCloudMailer(cfg: Config, link: Link, sendUpNow: () => Promise<unknown>, f: Fetch = fetch): Mailer {
  const call = caller(cfg, link, f);
  return {
    async send() { throw new HttpError(503, 'email_not_configured', 'A site server only sends receipts through the cloud'); },
    async sendReceipt(orderId, to) {
      await sendUpNow();
      const r = await call('/v1/proxy/email', { orderId, email: to }, 30_000);
      if (r.status !== 200) fail(r.status, r.json);
    },
  };
}
