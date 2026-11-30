import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo, DojoIntent } from '../payments/dojo.js';

const Uuid = z.uuid();
const StartCard = z.object({ amountPence: z.number().int().min(1).max(10_000_000) }).strict();
const Signature = z.object({ accepted: z.boolean() }).strict();

type Attempt = {
  id: string; order_id: string; site_id: number; amount_pence: number; terminal_id: string;
  payment_intent_id: string; terminal_session_id: string | null; status: string; detail: string | null;
};

// Dojo session states, grouped by what they mean for the bill.
const SUCCESS = new Set(['Captured', 'Authorized']);
const DECLINED = new Set(['Declined']);
const CANCELLED = new Set(['Canceled', 'Cancelled', 'Expired', 'SignatureVerificationRejected']);
const FAILED = new Set(['Failed', 'Error']);
const SIGNATURE = new Set(['SignatureVerificationRequired']);

/**
 * Card machine payments. The till only ever asks "take £x on the card machine" and "how is it
 * going?". The server creates the payment at Dojo, sends it to the machine, and records a card
 * payment only after reading the payment back from Dojo and checking it matches this bill.
 */
export function cardRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  dojo: Dojo | null;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
}) {
  const { pool, dojo, ctxOf, loadOrder } = opts;

  function need(): Dojo {
    if (!dojo) throw new HttpError(503, 'card_not_configured', 'Card machines are not connected yet');
    return dojo;
  }

  async function view(c: pg.PoolClient, a: Attempt) {
    return {
      attempt: { id: a.id, status: a.status, amount_pence: a.amount_pence, detail: a.detail },
      order: a.status === 'approved' ? await loadOrder(c, a.order_id) : undefined,
    };
  }

  async function getAttempt(c: pg.PoolClient, id: string): Promise<Attempt> {
    const r = await c.query<Attempt>(`select * from card_attempt where id = $1`, [id]);
    if (!r.rows[0]) throw new HttpError(404, 'not_found', 'Card payment not found');
    return r.rows[0];
  }

  async function finish(req: FastifyRequest, a: Attempt, status: 'declined' | 'cancelled' | 'failed', detail: string) {
    return withTx(pool, ctxOf(req), async (c) => {
      const r = await c.query<Attempt>(
        `update card_attempt set status = $2, detail = $3 where id = $1 and status in ('started', 'signature') returning *`,
        [a.id, status, detail.slice(0, 200)]);
      if (r.rows[0]) {
        await c.query(`select journal_app_event($1, $2)`, [`card.${status}`, { attempt: a.id, order: a.order_id, amount: a.amount_pence, detail }]);
      }
      return view(c, r.rows[0] ?? await getAttempt(c, a.id));
    });
  }

  /** Is this Dojo payment exactly the one we asked for? */
  function matches(a: Attempt, intent: DojoIntent): string | null {
    if (intent.id !== a.payment_intent_id) return 'payment id differs';
    if (!SUCCESS.has(intent.status)) return `payment is ${intent.status || 'unknown'}`;
    if (intent.amount.currencyCode !== 'GBP') return 'currency is not GBP';
    if (intent.amount.value !== a.amount_pence) return `amount is ${intent.amount.value}, expected ${a.amount_pence}`;
    if (intent.metadata?.attemptId !== a.id || intent.metadata?.orderId !== a.order_id) return 'payment belongs to a different bill';
    return null;
  }

  async function settle(req: FastifyRequest, a: Attempt) {
    const d = need();
    const intent = await d.getIntent(a.payment_intent_id);
    const wrong = matches(a, intent);
    if (wrong) {
      // Never record it. If money was taken, give it back, and leave a trail.
      if (SUCCESS.has(intent.status)) {
        await d.refund(a.payment_intent_id, intent.amount.value, a.id, 'Did not match the bill').catch(() => {});
      }
      return finish(req, a, 'failed', `Dojo payment did not match (${wrong}); refunded`);
    }
    try {
      return await withTx(pool, ctxOf(req), async (c) => {
        const upd = await c.query(`update card_attempt set status = 'approved', detail = null where id = $1 and status in ('started', 'signature')`, [a.id]);
        if (upd.rowCount) {
          await c.query(
            `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
             values ($1, app_site(), $2, 'card', $3, $3, $4, app_staff(), app_device())`,
            [a.order_id, a.id, a.amount_pence, a.payment_intent_id]);
        }
        return view(c, await getAttempt(c, a.id));
      });
    } catch (err) {
      // The card was charged but the bill would not take the payment (it changed meanwhile).
      // Refund straight away so the guest is never charged for something not on a bill.
      await d.refund(a.payment_intent_id, a.amount_pence, a.id, 'Bill changed during payment').catch(() => {});
      return finish(req, a, 'failed', 'The bill changed while the card was being taken, so the card payment was refunded. Take it again');
    }
  }

  async function refresh(req: FastifyRequest, a: Attempt) {
    if (!['started', 'signature'].includes(a.status)) {
      return withTx(pool, ctxOf(req), (c) => view(c, a));
    }
    const d = need();
    if (!a.terminal_session_id) return finish(req, a, 'failed', 'The card machine was never started');
    const s = await d.getSession(a.terminal_session_id);
    if (SUCCESS.has(s.status)) return settle(req, a);
    if (DECLINED.has(s.status)) return finish(req, a, 'declined', 'Card declined');
    if (CANCELLED.has(s.status)) return finish(req, a, 'cancelled', s.status === 'Expired' ? 'Timed out on the card machine' : 'Cancelled');
    if (FAILED.has(s.status)) return finish(req, a, 'failed', 'The card machine reported a problem');
    const want = SIGNATURE.has(s.status) ? 'signature' : 'started';
    return withTx(pool, ctxOf(req), async (c) => {
      if (want !== a.status) {
        await c.query(`update card_attempt set status = $2 where id = $1 and status in ('started', 'signature')`, [a.id, want]);
        if (want === 'signature') await c.query(`select journal_app_event('card.signature', $1)`, [{ attempt: a.id, order: a.order_id }]);
      }
      return view(c, await getAttempt(c, a.id));
    });
  }

  // Take a card payment for part or all of the bill on this till's card machine.
  app.post('/v1/orders/:id/card', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const body = StartCard.parse(req.body);
    const d = need();
    const attemptId = randomUUID();

    const pre = await withTx(pool, ctxOf(req), async (c) => {
      const dev = await c.query<{ dojo_terminal_id: string | null }>(`select dojo_terminal_id from device where id = app_device()`);
      const terminal = dev.rows[0]?.dojo_terminal_id;
      if (!terminal) throw new HttpError(409, 'no_card_machine', 'This till has no card machine linked. A manager can link one in the back office');
      const o = await c.query<{ status: string; left: number; site: string }>(
        `select o.status, order_due(o.id) - order_paid(o.id) as left, s.code as site
           from guest_order o join site s on s.id = o.site_id where o.id = $1`, [orderId]);
      if (!o.rows[0]) throw new HttpError(404, 'not_found', 'Order not found');
      if (o.rows[0].status !== 'open') throw new HttpError(409, 'not_allowed', 'This bill is closed');
      if (body.amountPence > o.rows[0].left) throw new HttpError(409, 'not_allowed', 'That is more than is left to pay');
      const live = await c.query(`select 1 from card_attempt where order_id = $1 and status in ('started', 'signature')`, [orderId]);
      if (live.rowCount) throw new HttpError(409, 'card_in_progress', 'The card machine is already taking a payment on this bill');
      return { terminal, site: o.rows[0].site };
    });

    const intent = await d.createIntent({
      amountPence: body.amountPence,
      reference: `${pre.site}-${orderId.slice(0, 8)}-${attemptId.slice(0, 8)}`,
      metadata: { attemptId, orderId, site: pre.site },
    });
    if (intent.amount.value !== body.amountPence || intent.amount.currencyCode !== 'GBP') {
      throw new HttpError(502, 'card_provider_error', 'Dojo created the payment for the wrong amount');
    }

    const a = await withTx(pool, ctxOf(req), async (c) => {
      const r = await c.query<Attempt>(
        `insert into card_attempt (id, order_id, site_id, device_id, staff_id, amount_pence, terminal_id, payment_intent_id)
         values ($1, $2, app_site(), app_device(), app_staff(), $3, $4, $5) returning *`,
        [attemptId, orderId, body.amountPence, pre.terminal, intent.id]);
      await c.query(`select journal_app_event('card.started', $1)`, [{ attempt: attemptId, order: orderId, amount: body.amountPence, terminal: pre.terminal }]);
      return r.rows[0]!;
    });

    let session;
    try {
      session = await d.startSession(pre.terminal, intent.id);
    } catch (err) {
      const msg = err instanceof HttpError ? err.message : 'Could not start the card machine';
      return finish(req, a, 'failed', msg);
    }
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`update card_attempt set terminal_session_id = $2 where id = $1`, [a.id, session.id]);
      return view(c, await getAttempt(c, a.id));
    });
  });

  // The till polls this every second or two while the card machine is busy.
  app.get('/v1/card/:attemptId', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const a = await withTx(pool, ctxOf(req), (c) => getAttempt(c, id));
    return refresh(req, a);
  });

  app.post('/v1/card/:attemptId/cancel', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const a = await withTx(pool, ctxOf(req), (c) => getAttempt(c, id));
    if (a.status === 'started' || a.status === 'signature') {
      if (a.terminal_session_id) await need().cancelSession(a.terminal_session_id).catch(() => {});
      // The machine decides: it may already have taken the card, in which case it is kept.
      return refresh(req, a);
    }
    return withTx(pool, ctxOf(req), (c) => view(c, a));
  });

  // Signature cards: the staff member checks the signature against the card.
  app.post('/v1/card/:attemptId/signature', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const body = Signature.parse(req.body);
    const a = await withTx(pool, ctxOf(req), (c) => getAttempt(c, id));
    if (a.status !== 'signature' || !a.terminal_session_id) throw new HttpError(409, 'not_allowed', 'No signature is waiting');
    await need().signature(a.terminal_session_id, body.accepted);
    return refresh(req, { ...a });
  });
}
