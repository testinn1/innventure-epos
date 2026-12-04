import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo, DojoIntent } from '../payments/dojo.js';

const Uuid = z.uuid();
const Pin = z.string().regex(/^\d{4,8}$/);
const StartCard = z.object({ amountPence: z.number().int().min(1).max(10_000_000) }).strict();
const Signature = z.object({ accepted: z.boolean() }).strict();
const Confirm = z.object({ approverPin: Pin.optional() }).strict();

type Attempt = {
  id: string; order_id: string; site_id: number; device_id: string; staff_id: number; amount_pence: number;
  terminal_id: string; payment_intent_id: string; terminal_session_id: string | null; status: string;
  detail: string | null; last_event: string | null;
};
type View = { attempt: { id: string; status: string; amount_pence: number; detail: string | null; prompt: string | null }; order?: unknown; notice?: string };

// Dojo terminal session states, grouped by what they mean for the bill.
const SUCCESS = new Set(['Captured', 'Authorized']);
const DECLINED = new Set(['Declined']);
const CANCELLED = new Set(['Canceled', 'Cancelled', 'SignatureVerificationRejected']);
const UNKNOWN = new Set(['Expired']); // Dojo lost the machine: it cannot say whether the card was charged
const SIGNATURE = new Set(['SignatureVerificationRequired']);
const LIVE = ['started', 'signature', 'unknown'];

const PROMPTS: Record<string, string> = {
  PresentCard: 'Tap, insert or swipe the card', EnterPin: 'Guest is entering their PIN', PleaseWait: 'Please wait…',
  RemoveCard: 'Remove the card', InsertCard: 'Insert the card', CardRead: 'Card read', Processing: 'Processing…',
};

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
  managerFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number>;
}) {
  const engine = cardEngine(opts.pool, opts.dojo, opts.loadOrder);
  const { pool, ctxOf } = opts;
  const { need, getAttempt, view, refresh, finish, settleManually } = engine;

  // Take a card payment for part or all of the bill on this till's card machine.
  app.post('/v1/orders/:id/card', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const body = StartCard.parse(req.body);
    const d = need();
    const ctx = ctxOf(req);
    const attemptId = randomUUID();

    const pre = await withTx(pool, ctx, async (c) => {
      const dev = await c.query<{ dojo_terminal_id: string | null }>(`select dojo_terminal_id from device where id = app_device()`);
      const terminal = dev.rows[0]?.dojo_terminal_id;
      if (!terminal) throw new HttpError(409, 'no_card_machine', 'This till has no card machine linked. A manager can link one in the back office');
      const o = await c.query<{ status: string; left: number; site: string }>(
        `select o.status, order_due(o.id) - order_paid(o.id) as left, s.code as site
           from guest_order o join site s on s.id = o.site_id where o.id = $1`, [orderId]);
      if (!o.rows[0]) throw new HttpError(404, 'not_found', 'Order not found');
      if (o.rows[0].status !== 'open') throw new HttpError(409, 'not_allowed', 'This bill is closed');
      if (body.amountPence > o.rows[0].left) throw new HttpError(409, 'not_allowed', 'That is more than is left to pay');
      const live = await c.query(`select 1 from card_attempt where order_id = $1 and status = any($2)`, [orderId, LIVE]);
      if (live.rowCount) throw new HttpError(409, 'card_in_progress', 'The card machine is already taking a payment on this bill, or one needs checking');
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

    const a = await withTx(pool, ctx, async (c) => {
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
      return finish(ctx, a, 'failed', err instanceof HttpError ? err.message : 'Could not start the card machine');
    }
    return withTx(pool, ctx, async (c) => {
      await c.query(`update card_attempt set terminal_session_id = $2 where id = $1`, [a.id, session.id]);
      return view(c, await getAttempt(c, a.id));
    });
  });

  // The till polls this about once a second while the card machine is busy.
  app.get('/v1/card/:attemptId', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const a = await withTx(pool, ctxOf(req), (c) => getAttempt(c, id));
    return refresh(ctxOf(req), a);
  });

  app.post('/v1/card/:attemptId/cancel', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const ctx = ctxOf(req);
    const a = await withTx(pool, ctx, (c) => getAttempt(c, id));
    if ((a.status === 'started' || a.status === 'signature') && a.terminal_session_id) {
      try {
        await need().cancelSession(a.terminal_session_id);
      } catch (err) {
        // Dojo refuses once the card is on the machine: the payment carries on and the till keeps watching.
        if (err instanceof HttpError && err.code === 'card_too_late') return { ...(await refresh(ctx, a)), notice: err.message };
        throw err;
      }
    }
    return refresh(ctx, a);
  });

  // Signature cards: the staff member checks the signature against the card.
  app.post('/v1/card/:attemptId/signature', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const body = Signature.parse(req.body);
    const a = await withTx(pool, ctxOf(req), (c) => getAttempt(c, id));
    if (a.status !== 'signature' || !a.terminal_session_id) throw new HttpError(409, 'not_allowed', 'No signature is waiting');
    await need().signature(a.terminal_session_id, body.accepted);
    return refresh(ctxOf(req), a);
  });

  // Dojo could not say whether the card was charged. A manager checks the card machine's screen
  // or slip and confirms with their PIN; this is journaled with the Dojo payment id.
  app.post('/v1/card/:attemptId/confirm-paid', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const body = Confirm.parse(req.body);
    const ctx = ctxOf(req);
    // One last look at Dojo first: if it now knows, it decides, not the manager.
    const before = await withTx(pool, ctx, (c) => getAttempt(c, id));
    if (before.status !== 'unknown') throw new HttpError(409, 'not_allowed', 'Only a card payment in doubt can be confirmed by hand');
    const now = await refresh(ctx, before);
    if (now.attempt.status !== 'unknown') return now;
    const manager = await withTx(pool, ctx, (c) => opts.managerFor(c, req, body.approverPin));
    return settleManually(ctx, before, manager);
  });

  // Staff checked the machine and the card was not charged.
  app.post('/v1/card/:attemptId/not-paid', async (req) => {
    const id = Uuid.parse((req.params as { attemptId: string }).attemptId);
    const ctx = ctxOf(req);
    const a = await withTx(pool, ctx, (c) => getAttempt(c, id));
    if (a.status !== 'unknown') throw new HttpError(409, 'not_allowed', 'Only a card payment in doubt can be marked as not paid');
    const now = await refresh(ctx, a);
    if (now.attempt.status !== 'unknown') return now;
    const done = await finish(ctx, a, 'cancelled', 'Checked on the card machine: not paid', 'card.not_paid');
    // Keep asking Dojo for a day: if the card was taken after all, it is refunded automatically.
    await withTx(pool, ctx, (c) => c.query(`update card_attempt set recheck_until = now() + interval '24 hours' where id = $1`, [a.id]));
    return done;
  });

  return engine;
}

/** The card payment logic, shared by the till's requests and the background check. */
export function cardEngine(pool: pg.Pool, dojo: Dojo | null, loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>) {
  function need(): Dojo {
    if (!dojo) throw new HttpError(503, 'card_not_configured', 'Card machines are not connected yet');
    return dojo;
  }

  async function view(c: pg.PoolClient, a: Attempt): Promise<View> {
    return {
      attempt: {
        id: a.id, status: a.status, amount_pence: a.amount_pence, detail: a.detail,
        prompt: a.last_event ? PROMPTS[a.last_event] ?? null : null,
      },
      order: a.status === 'approved' ? await loadOrder(c, a.order_id) : undefined,
    };
  }

  async function getAttempt(c: pg.PoolClient, id: string): Promise<Attempt> {
    const r = await c.query<Attempt>(`select * from card_attempt where id = $1`, [id]);
    if (!r.rows[0]) throw new HttpError(404, 'not_found', 'Card payment not found');
    return r.rows[0];
  }

  async function finish(ctx: ActorContext, a: Attempt, status: 'declined' | 'cancelled' | 'failed', detail: string, event = `card.${status}`) {
    return withTx(pool, ctx, async (c) => {
      const r = await c.query<Attempt>(
        `update card_attempt set status = $2, detail = $3 where id = $1 and status = any($4) returning *`,
        [a.id, status, detail.slice(0, 200), LIVE]);
      if (r.rows[0]) await c.query(`select journal_app_event($1, $2)`, [event, { attempt: a.id, order: a.order_id, amount: a.amount_pence, detail }]);
      return view(c, r.rows[0] ?? await getAttempt(c, a.id));
    });
  }

  /** Is this Dojo payment exactly the one we asked for? Returns the tip, or why not. */
  function check(a: Attempt, intent: DojoIntent): { tip: number } | { wrong: string } {
    if (intent.id !== a.payment_intent_id) return { wrong: 'payment id differs' };
    if (!SUCCESS.has(intent.status)) return { wrong: `payment is ${intent.status || 'unknown'}` };
    if (intent.amount.currencyCode !== 'GBP') return { wrong: 'currency is not GBP' };
    if (intent.amount.value !== a.amount_pence) return { wrong: `amount is ${intent.amount.value}, expected ${a.amount_pence}` };
    if (intent.metadata?.attemptId !== a.id || intent.metadata?.orderId !== a.order_id) return { wrong: 'payment belongs to a different bill' };
    const total = intent.totalAmount;
    if (!total) return { tip: 0 };
    if (total.currencyCode !== 'GBP' || !Number.isInteger(total.value) || total.value < a.amount_pence) return { wrong: 'total taken is less than the bill' };
    const tip = total.value - a.amount_pence;
    if (tip > Math.max(5000, a.amount_pence)) return { wrong: `tip of ${tip} is implausibly large` };
    return { tip };
  }

  async function record(ctx: ActorContext, a: Attempt, tip: number) {
    const d = need();
    try {
      return await withTx(pool, ctx, async (c) => {
        const upd = await c.query(
          `update card_attempt set status = 'approved', detail = null, gratuity_pence = $2 where id = $1 and status = any($3)`,
          [a.id, tip, LIVE]);
        if (upd.rowCount) {
          await c.query(
            `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, gratuity_pence, taken_by, taken_device)
             values ($1, app_site(), $2, 'card', $3, $3, $4, $5, app_staff(), app_device())`,
            [a.order_id, a.id, a.amount_pence, a.payment_intent_id, tip]);
        }
        return view(c, await getAttempt(c, a.id));
      });
    } catch (err) {
      // Did it go through after all (the answer was lost on the way back)? Then it is recorded: no refund.
      const now = await withTx(pool, ctx, (c) => getAttempt(c, a.id));
      if (now.status === 'approved') return withTx(pool, ctx, (c) => view(c, now));
      // A database hiccup is not a reason to refund a guest: leave the payment waiting, and the
      // till (or the background check) records it on the next look. Only the bill's own rules
      // refusing the payment (it changed meanwhile) mean the money must go back.
      const code = (err as { code?: string })?.code ?? '';
      const refused = /^(23|P0)/.test(code) || code === '42501';
      if (!refused) throw err;
      // The card was charged but the bill would not take the payment (it changed meanwhile).
      // Refund straight away so the guest is never charged for something not on a bill.
      await d.refund(a.payment_intent_id, a.amount_pence + tip, a.id, 'Bill changed during payment').catch(() => {});
      return finish(ctx, a, 'failed', 'The bill changed while the card was being taken, so the card payment was refunded. Take it again');
    }
  }

  async function settle(ctx: ActorContext, a: Attempt) {
    const d = need();
    const intent = await d.getIntent(a.payment_intent_id);
    const r = check(a, intent);
    if ('wrong' in r) {
      // Never record it. If money was taken, give it back, and leave a trail.
      if (SUCCESS.has(intent.status)) {
        await d.refund(a.payment_intent_id, intent.totalAmount?.value ?? intent.amount.value, a.id, 'Did not match the bill').catch(() => {});
      }
      return finish(ctx, a, 'failed', `Dojo payment did not match (${r.wrong}); refunded`);
    }
    return record(ctx, a, r.tip);
  }

  async function settleManually(ctx: ActorContext, a: Attempt, managerId: number) {
    return withTx(pool, ctx, async (c) => {
      const upd = await c.query(
        `update card_attempt set status = 'approved', confirmed_by = $2, gratuity_pence = 0,
                detail = 'Confirmed by a manager from the card machine' where id = $1 and status = 'unknown'`, [a.id, managerId]);
      if (upd.rowCount) {
        await c.query(
          `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
           values ($1, app_site(), $2, 'card', $3, $3, $4, app_staff(), app_device())`,
          [a.order_id, a.id, a.amount_pence, a.payment_intent_id]);
      }
      return view(c, await getAttempt(c, a.id));
    });
  }

  async function refresh(ctx: ActorContext, a: Attempt): Promise<View> {
    if (!LIVE.includes(a.status)) return withTx(pool, ctx, (c) => view(c, a));
    const d = need();
    if (!a.terminal_session_id) return finish(ctx, a, 'failed', 'The card machine was never started');

    if (a.status === 'unknown') {
      // Keep asking Dojo about the payment itself; if it turns up captured, record it.
      const intent = await d.getIntent(a.payment_intent_id);
      if (SUCCESS.has(intent.status)) return settle(ctx, a);
      return withTx(pool, ctx, (c) => view(c, a));
    }

    const s = await d.getSession(a.terminal_session_id);
    if (SUCCESS.has(s.status)) return settle(ctx, a);
    if (DECLINED.has(s.status)) return finish(ctx, a, 'declined', 'Card declined');
    if (CANCELLED.has(s.status)) return finish(ctx, a, 'cancelled', 'Cancelled');
    if (UNKNOWN.has(s.status)) {
      const intent = await d.getIntent(a.payment_intent_id);
      if (SUCCESS.has(intent.status)) return settle(ctx, a);
      return withTx(pool, ctx, async (c) => {
        const r = await c.query(
          `update card_attempt set status = 'unknown',
                  detail = 'Dojo lost touch with the card machine. Check its screen or slip to see if the card was charged'
            where id = $1 and status in ('started', 'signature')`, [a.id]);
        if (r.rowCount) await c.query(`select journal_app_event('card.unknown', $1)`, [{ attempt: a.id, order: a.order_id, amount: a.amount_pence }]);
        return view(c, await getAttempt(c, a.id));
      });
    }
    const want = SIGNATURE.has(s.status) ? 'signature' : 'started';
    return withTx(pool, ctx, async (c) => {
      if (want !== a.status || s.lastEvent !== a.last_event) {
        await c.query(`update card_attempt set status = $2, last_event = $3 where id = $1 and status in ('started', 'signature')`,
          [a.id, want, s.lastEvent]);
        if (want === 'signature' && a.status !== 'signature') {
          await c.query(`select journal_app_event('card.signature', $1)`, [{ attempt: a.id, order: a.order_id }]);
        }
      }
      return view(c, await getAttempt(c, a.id));
    });
  }

  /**
   * Background check: if a till is closed or loses its connection mid-payment, the server
   * still finds out from Dojo and records (or rejects) the payment.
   */
  async function sweep(log?: FastifyBaseLogger, idleSeconds = 15) {
    if (!dojo) return 0;
    const { rows } = await pool.query<{ id: string; site_id: number; staff_id: number; device_id: string }>(
      `select * from card_attempts_to_check($1)`, [idleSeconds]);
    for (const r of rows) {
      const ctx = { siteId: r.site_id, staffId: r.staff_id, deviceId: r.device_id };
      try {
        const a = await withTx(pool, ctx, (c) => getAttempt(c, r.id));
        await refresh(ctx, a);
      } catch (err) {
        log?.warn({ attempt: r.id, err: err instanceof Error ? err.message : String(err) }, 'card check failed');
      }
    }
    // Payments staff marked "not charged": if Dojo now shows the card was taken, give it back.
    const later = (await pool.query<{ id: string; site_id: number; staff_id: number; device_id: string }>(
      `select * from card_not_paid_to_check()`)).rows;
    for (const r of later) {
      const ctx = { siteId: r.site_id, staffId: r.staff_id, deviceId: r.device_id };
      try {
        const a = await withTx(pool, ctx, (c) => getAttempt(c, r.id));
        const intent = await dojo.getIntent(a.payment_intent_id);
        if (SUCCESS.has(intent.status)) {
          const amount = intent.totalAmount?.value ?? intent.amount.value;
          await dojo.refund(a.payment_intent_id, amount, `${a.id}-late`, 'Marked not charged on the till');
          await withTx(pool, ctx, async (c) => {
            await c.query(`update card_attempt set recheck_until = null, last_checked_at = now(),
                             detail = 'Marked not charged, but Dojo later showed it taken: refunded to the card' where id = $1`, [a.id]);
            await c.query(`select journal_app_event('card.charged_after_not_paid', $1)`,
              [{ attempt: a.id, order: a.order_id, amount, payment_intent_id: a.payment_intent_id, refunded: true }]);
          });
        } else {
          await withTx(pool, ctx, (c) => c.query(`update card_attempt set last_checked_at = now() where id = $1`, [a.id]));
        }
      } catch (err) {
        log?.warn({ attempt: r.id, err: err instanceof Error ? err.message : String(err) }, 'card re-check failed');
      }
    }
    return rows.length + later.length;
  }

  return { need, view, getAttempt, finish, refresh, settleManually, sweep };
}
