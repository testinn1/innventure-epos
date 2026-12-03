import { HttpError } from '../lib/errors.js';

/**
 * Talks to Dojo's API (https://docs.dojo.tech). Only the server holds the Dojo key; tills
 * never see it and never talk to Dojo themselves.
 *
 * Flow for one card payment:
 *   1. create a payment intent for the exact amount, tagged with our attempt and bill ids
 *   2. start a terminal session on the till's card machine for that intent
 *   3. poll the session; when Dojo says Captured, read the payment intent back from Dojo
 *      and check its status, amount, currency and tags before recording anything
 */

export type SessionStatus =
  | 'InitiateRequested' | 'Initiated' | 'SignatureVerificationRequired' | 'SignatureVerificationInProgress'
  | 'SignatureVerificationAccepted' | 'SignatureVerificationRejected' | 'CancelRequested'
  | 'Authorized' | 'Captured' | 'Declined' | 'Canceled' | 'Expired' | 'Failed' | string;

export interface DojoIntent {
  id: string;
  status: string;
  amount: { value: number; currencyCode: string };
  /** What was actually taken, including any tip added on the card machine. */
  totalAmount?: { value: number; currencyCode: string };
  reference?: string;
  metadata?: Record<string, string>;
}

export interface DojoTerminal { id: string; tid: string | null; status: string; name: string | null }

export interface Dojo {
  createIntent(p: { amountPence: number; reference: string; metadata: Record<string, string>; hold?: { expireIn: string } }): Promise<DojoIntent>;
  /** Pre-authorisations: raise the amount held, take from it, or let it go. */
  setAmount(paymentIntentId: string, amountPence: number): Promise<void>;
  capture(paymentIntentId: string, amountPence: number, idempotencyKey: string): Promise<{ captureId: string }>;
  reverse(paymentIntentId: string, idempotencyKey: string): Promise<void>;
  getIntent(id: string): Promise<DojoIntent>;
  startSession(terminalId: string, paymentIntentId: string): Promise<{ id: string; status: SessionStatus }>;
  getSession(id: string): Promise<{ id: string; status: SessionStatus; lastEvent: string | null }>;
  cancelSession(id: string): Promise<void>;
  signature(id: string, accepted: boolean): Promise<void>;
  refund(paymentIntentId: string, amountPence: number, idempotencyKey: string, reason: string): Promise<{ refundId: string | null }>;
  terminals(): Promise<DojoTerminal[]>;
}

export interface DojoSettings {
  apiKey: string;
  softwareHouseId: string;
  resellerId: string;
  baseUrl: string;
  version: string;
  timeoutMs?: number;
}

const ID = /^[A-Za-z0-9_-]{1,120}$/;
function safeId(v: unknown, what: string): string {
  if (typeof v !== 'string' || !ID.test(v)) throw new HttpError(502, 'card_provider_error', `Dojo sent back an unexpected ${what}`);
  return v;
}

export function makeDojo(s: DojoSettings): Dojo {
  const base = s.baseUrl.replace(/\/+$/, '');
  const timeout = s.timeoutMs ?? 10_000;

  async function call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, terminal = false) {
    const headers: Record<string, string> = {
      authorization: `Basic ${s.apiKey}`,
      version: s.version,
      accept: 'application/json',
      ...extra,
    };
    if (terminal) {
      headers['software-house-id'] = s.softwareHouseId;
      headers['reseller-id'] = s.resellerId;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
    } catch {
      throw new HttpError(503, 'card_provider_unreachable', 'Could not reach Dojo. Check the internet connection and try again');
    }
    const text = await res.text();
    if (!res.ok) {
      // Dojo's own error text is not shown to staff or logged in full; it can echo request data.
      if (res.status === 401 || res.status === 403) throw new HttpError(503, 'card_not_configured', 'The Dojo connection is not set up correctly');
      if (res.status === 404) throw new HttpError(404, 'card_not_found', 'Dojo does not recognise that card machine or payment');
      if (res.status === 409) throw new HttpError(409, 'card_machine_busy', 'The card machine is busy. Finish or cancel what is on it and try again');
      if (res.status === 422) throw new HttpError(409, 'card_too_late', 'Too late to cancel: the card is already on the machine. Wait for it to finish');
      throw new HttpError(502, 'card_provider_error', `Dojo refused the request (${res.status})`);
    }
    if (!text) return {};
    try { return JSON.parse(text) as Record<string, unknown>; } catch {
      throw new HttpError(502, 'card_provider_error', 'Dojo sent back something unexpected');
    }
  }

  function intentOf(j: Record<string, unknown>): DojoIntent {
    const amount = (j.amount ?? {}) as { value?: unknown; currencyCode?: unknown };
    const total = j.totalAmount as { value?: unknown; currencyCode?: unknown } | undefined;
    return {
      totalAmount: total && typeof total === 'object' ? { value: Number(total.value), currencyCode: String(total.currencyCode ?? '') } : undefined,
      id: safeId(j.id, 'payment id'),
      status: String(j.status ?? ''),
      amount: { value: Number(amount.value), currencyCode: String(amount.currencyCode ?? '') },
      reference: typeof j.reference === 'string' ? j.reference : undefined,
      metadata: (j.metadata && typeof j.metadata === 'object' ? j.metadata : {}) as Record<string, string>,
    };
  }

  function sessionOf(j: Record<string, unknown>) {
    // The latest prompt on the machine (PresentCard, EnterPin, RemoveCard...), for the till to show.
    const ev = Array.isArray(j.notificationEvents) ? j.notificationEvents as { notificationType?: unknown; createdAt?: unknown }[] : [];
    const last = ev.filter((e) => typeof e?.notificationType === 'string')
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))).at(-1)?.notificationType as string | undefined;
    return {
      id: safeId(j.terminalSessionId ?? j.id, 'session id'),
      status: String(j.status ?? ''),
      lastEvent: last && /^[A-Za-z]{1,40}$/.test(last) ? last : null,
    };
  }

  return {
    async createIntent({ amountPence, reference, metadata, hold }) {
      return intentOf(await call('POST', '/payment-intents', {
        amount: { value: amountPence, currencyCode: 'GBP' },
        reference, metadata,
        // A hold is let go by Dojo when it expires if nothing was taken (never taken automatically).
        ...(hold ? { captureMode: 'Manual', autoExpireAction: 'Release', autoExpireIn: hold.expireIn } : { captureMode: 'Auto' }),
      }));
    },
    async setAmount(paymentIntentId, amountPence) {
      await call('POST', `/payment-intents/${encodeURIComponent(safeId(paymentIntentId, 'payment id'))}/amount`, { amount: { value: amountPence, currencyCode: 'GBP' } });
    },
    async capture(paymentIntentId, amountPence, idempotencyKey) {
      const j = await call('POST', `/payment-intents/${encodeURIComponent(safeId(paymentIntentId, 'payment id'))}/captures`, { amount: amountPence }, { idempotencyKey });
      return { captureId: safeId(j.captureId, 'capture id') };
    },
    async reverse(paymentIntentId, idempotencyKey) {
      await call('POST', `/payment-intents/${encodeURIComponent(safeId(paymentIntentId, 'payment id'))}/reversal`, {}, { idempotencyKey });
    },
    async getIntent(id) {
      return intentOf(await call('GET', `/payment-intents/${encodeURIComponent(safeId(id, 'payment id'))}`));
    },
    async startSession(terminalId, paymentIntentId) {
      return sessionOf(await call('POST', '/terminal-sessions', {
        terminalId: safeId(terminalId, 'card machine id'),
        details: { sessionType: 'Sale', sale: { paymentIntentId: safeId(paymentIntentId, 'payment id') } },
      }, {}, true));
    },
    async getSession(id) {
      return sessionOf(await call('GET', `/terminal-sessions/${encodeURIComponent(safeId(id, 'session id'))}`, undefined, {}, true));
    },
    async cancelSession(id) {
      await call('PUT', `/terminal-sessions/${encodeURIComponent(safeId(id, 'session id'))}/cancel`, undefined, {}, true);
    },
    async signature(id, accepted) {
      await call('PUT', `/terminal-sessions/${encodeURIComponent(safeId(id, 'session id'))}/signature`, { accepted }, {}, true);
    },
    async refund(paymentIntentId, amountPence, idempotencyKey, reason) {
      const j = await call('POST', `/payment-intents/${encodeURIComponent(safeId(paymentIntentId, 'payment id'))}/refunds`,
        { amount: amountPence, refundReason: reason.slice(0, 100) }, { idempotencyKey });
      return { refundId: typeof j.refundId === 'string' && ID.test(j.refundId) ? j.refundId : null };
    },
    async terminals() {
      const j = await call('GET', '/terminals?statuses=Available&statuses=InUse&statuses=Offline', undefined, {}, true);
      const list = Array.isArray(j) ? j : Array.isArray((j as { terminals?: unknown }).terminals) ? (j as { terminals: unknown[] }).terminals : [];
      return list.flatMap((t) => {
        const r = t as { id?: unknown; status?: unknown; properties?: { tid?: unknown; name?: unknown } };
        if (typeof r.id !== 'string' || !ID.test(r.id)) return [];
        return [{
          id: r.id, status: String(r.status ?? 'Unknown'),
          tid: typeof r.properties?.tid === 'string' ? r.properties.tid : null,
          name: typeof r.properties?.name === 'string' ? r.properties.name.slice(0, 60) : null,
        }];
      });
    },
  };
}
