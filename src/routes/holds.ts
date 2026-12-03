import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo } from '../payments/dojo.js';

const Uuid = z.uuid();
const Pin = z.string().regex(/^\d{4,8}$/);
const Ref = z.string().trim().min(3).max(60).regex(/^[\w ./#-]+$/, 'Letters, numbers and - / # . only');

type Hold = {
  id: string; order_id: string; site_id: number; asked_pence: number; held_pence: number; captured_pence: number;
  terminal_id: string; payment_intent_id: string; terminal_session_id: string | null; status: string;
  expires_at: string; detail: string | null;
};
const LIVE = ['started', 'signature'];
const PROMPTS: Record<string, string> = {
  PresentCard: 'Tap, insert or swipe the card', EnterPin: 'Guest is entering their PIN', PleaseWait: 'Please wait…',
  RemoveCard: 'Remove the card', InsertCard: 'Insert the card', Processing: 'Processing…',
};

/** Dojo holds last under 7 days: the stay plus a day, up to 6. As dd.hh:MM:ss. */
export const holdExpiry = (nights: number) => {
  const days = Math.max(1, Math.min(6, nights + 1));
  return { expireIn: `0${days}.00:00:00`, days };
};

/**
 * Hotel stays. Check-in opens a room bill and holds an amount on the guest's card with the
 * Dojo card machine (a pre-authorisation: nothing is taken). Check-out takes the bill from the
 * hold, raising it first if the bill is more. Only the server talks to Dojo.
 */
export function holdRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  dojo: Dojo | null;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
  managerFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number>;
}) {
  const { pool, ctxOf, loadOrder } = opts;
  const need = () => { if (!opts.dojo) throw new HttpError(503, 'card_not_configured', 'Card machines are not connected yet'); return opts.dojo; };
  const get = async (c: pg.PoolClient, id: string) => {
    const h = (await c.query<Hold & { last_event?: string }>(`select * from card_hold where id = $1`, [id])).rows[0];
    if (!h) throw new HttpError(404, 'not_found', 'Card hold not found');
    return h;
  };
  const view = async (c: pg.PoolClient, h: Hold, prompt: string | null = null) => ({
    hold: { id: h.id, status: h.status, asked_pence: h.asked_pence, held_pence: h.held_pence, expires_at: h.expires_at, detail: h.detail, prompt },
    order: await loadOrder(c, h.order_id),
  });
  const end = (ctx: ActorContext, h: Hold, status: string, detail: string) => withTx(pool, ctx, async (c) => {
    await c.query(`update card_hold set status = $2, detail = $3 where id = $1 and status = any($4)`, [h.id, status, detail.slice(0, 200), LIVE]);
    return view(c, await get(c, h.id));
  });

  /** Starts a hold on this till's card machine for an open room bill. */
  async function startHold(ctx: ActorContext, orderId: string, amountPence: number, nights: number) {
    const d = need();
    const pre = await withTx(pool, ctx, async (c) => {
      const terminal = (await c.query<{ t: string | null }>(`select dojo_terminal_id as t from device where id = app_device()`)).rows[0]?.t;
      if (!terminal) throw new HttpError(409, 'no_card_machine', 'This till has no card machine linked. A manager can link one in the back office');
      const live = await c.query(`select 1 from card_hold where order_id = $1 and status in ('started', 'signature', 'held')`, [orderId]);
      if (live.rowCount) throw new HttpError(409, 'hold_exists', 'This room already has a card hold');
      return { terminal, site: (await c.query<{ code: string }>(`select code from site where id = app_site()`)).rows[0]!.code };
    });
    const id = randomUUID();
    const { expireIn, days } = holdExpiry(nights);
    const intent = await d.createIntent({ amountPence, reference: `${pre.site}-ROOM-${id.slice(0, 8)}`, metadata: { holdId: id, orderId, site: pre.site }, hold: { expireIn } });
    if (intent.amount.value !== amountPence || intent.amount.currencyCode !== 'GBP') throw new HttpError(502, 'card_provider_error', 'Dojo set up the hold for the wrong amount');
    const h = await withTx(pool, ctx, async (c) => (await c.query<Hold>(
      `insert into card_hold (id, order_id, site_id, device_id, staff_id, asked_pence, terminal_id, payment_intent_id, expires_at)
       values ($1, $2, app_site(), app_device(), app_staff(), $3, $4, $5, now() + make_interval(days => $6)) returning *`,
      [id, orderId, amountPence, pre.terminal, intent.id, days])).rows[0]!);
    try {
      const s = await d.startSession(pre.terminal, intent.id);
      return withTx(pool, ctx, async (c) => {
        await c.query(`update card_hold set terminal_session_id = $2 where id = $1`, [h.id, s.id]);
        return view(c, await get(c, h.id));
      });
    } catch (err) {
      return end(ctx, h, 'failed', err instanceof HttpError ? err.message : 'Could not start the card machine');
    }
  }

  async function refresh(ctx: ActorContext, h: Hold) {
    if (!LIVE.includes(h.status) || !h.terminal_session_id) return withTx(pool, ctx, (c) => view(c, h));
    const d = need();
    const s = await d.getSession(h.terminal_session_id);
    if (s.status === 'Authorized' || s.status === 'Captured') {
      // Read the hold back from Dojo and check it is this one, for this amount, before relying on it.
      const i = await d.getIntent(h.payment_intent_id);
      if (i.status !== 'Authorized' || i.amount.value !== h.asked_pence || i.amount.currencyCode !== 'GBP'
          || i.metadata?.holdId !== h.id || i.metadata?.orderId !== h.order_id) {
        await d.reverse(h.payment_intent_id, `${h.id}-mismatch`).catch(() => {});
        return end(ctx, h, 'failed', `Dojo's hold did not match (${i.status}, ${i.amount.value}p); let go`);
      }
      return withTx(pool, ctx, async (c) => {
        await c.query(`update card_hold set status = 'held', held_pence = $2, detail = null where id = $1 and status = any($3)`, [h.id, i.amount.value, LIVE]);
        return view(c, await get(c, h.id));
      });
    }
    if (s.status === 'Declined') return end(ctx, h, 'declined', 'Card declined');
    if (['Canceled', 'Cancelled', 'SignatureVerificationRejected', 'Expired'].includes(s.status)) return end(ctx, h, 'cancelled', s.status === 'Expired' ? 'The card machine lost touch; take the hold again' : 'Cancelled');
    const want = s.status === 'SignatureVerificationRequired' ? 'signature' : 'started';
    return withTx(pool, ctx, async (c) => {
      if (want !== h.status) await c.query(`update card_hold set status = $2 where id = $1 and status = any($3)`, [h.id, want, LIVE]);
      return view(c, await get(c, h.id), s.lastEvent ? PROMPTS[s.lastEvent] ?? null : null);
    });
  }

  // Check in: open the room bill and hold an amount on the guest's card.
  app.post('/v1/rooms/check-in', async (req) => {
    const b = z.object({
      room: z.string().trim().min(1).max(20).regex(/^[\w '#-]+$/),
      guest: z.string().trim().min(2).max(80),
      bookingRef: Ref.optional(),
      nights: z.number().int().min(1).max(60),
      holdPence: z.number().int().min(0).max(1_000_000),
    }).strict().parse(req.body);
    const ctx = ctxOf(req);
    const orderId = await withTx(pool, ctx, async (c) => {
      const open = await c.query(`select 1 from guest_order where status = 'open' and order_type = 'room' and lower(table_label) = lower($1)`, [b.room]);
      if (open.rowCount) throw new HttpError(409, 'room_open', `Room ${b.room} already has an open bill`);
      return (await c.query<{ id: string }>(
        `insert into guest_order (site_id, order_type, table_label, room_guest, room_booking_ref, opened_by, opened_device)
         values (app_site(), 'room', $1, $2, $3, app_staff(), app_device()) returning id`, [b.room, b.guest, b.bookingRef ?? null])).rows[0]!.id;
    });
    if (b.holdPence === 0) return withTx(pool, ctx, async (c) => ({ hold: null, order: await loadOrder(c, orderId) }));
    if (b.holdPence < 100) throw new HttpError(400, 'bad_request', 'A hold is at least £1');
    return startHold(ctx, orderId, b.holdPence, b.nights);
  });

  // A hold on a room bill opened without one (or after a declined card).
  app.post('/v1/orders/:id/hold', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const b = z.object({ amountPence: z.number().int().min(100).max(1_000_000), nights: z.number().int().min(1).max(60) }).strict().parse(req.body);
    return startHold(ctxOf(req), id, b.amountPence, b.nights);
  });

  app.get('/v1/holds/:id', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const ctx = ctxOf(req);
    return refresh(ctx, await withTx(pool, ctx, (c) => get(c, id)));
  });

  app.post('/v1/holds/:id/cancel', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const ctx = ctxOf(req);
    const h = await withTx(pool, ctx, (c) => get(c, id));
    if (LIVE.includes(h.status) && h.terminal_session_id) {
      try { await need().cancelSession(h.terminal_session_id); }
      catch (err) { if (!(err instanceof HttpError && err.code === 'card_too_late')) throw err; }
    }
    return refresh(ctx, h);
  });

  app.post('/v1/holds/:id/signature', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const b = z.object({ accepted: z.boolean() }).strict().parse(req.body);
    const ctx = ctxOf(req);
    const h = await withTx(pool, ctx, (c) => get(c, id));
    if (h.status !== 'signature' || !h.terminal_session_id) throw new HttpError(409, 'not_allowed', 'No signature is waiting');
    await need().signature(h.terminal_session_id, b.accepted);
    return refresh(ctx, h);
  });

  // Check out: take what the room bill comes to from the hold. If the bill is more than the
  // hold, the hold is raised first; if Dojo will not, the hold is taken and the rest is paid
  // the usual way. A retry after a lost reply uses the same capture, so it is never taken twice.
  app.post('/v1/orders/:id/hold/take', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const ctx = ctxOf(req);
    const d = need();
    const pre = await withTx(pool, ctx, async (c) => {
      const h = (await c.query<Hold>(`select * from card_hold where order_id = $1 and status = 'held'`, [orderId])).rows[0];
      if (!h) throw new HttpError(409, 'no_hold', 'This bill has no card hold to take from');
      if (new Date(h.expires_at).getTime() < Date.now()) throw new HttpError(409, 'hold_expired', 'The card hold has expired: Dojo has let it go. Take the payment the usual way');
      const left = (await c.query<{ n: number }>(`select order_due($1) - order_paid($1) as n`, [orderId])).rows[0]!.n;
      if (left <= 0) throw new HttpError(409, 'nothing_owed', 'Nothing is owed on this bill');
      const started = (await c.query<{ id: string; amount_pence: number }>(`select id, amount_pence from card_hold_capture where hold_id = $1 and status = 'started'`, [h.id])).rows[0];
      return { h, left, started };
    });
    let { h } = pre;
    let notice: string | undefined;
    let cap = pre.started;
    if (!cap) {
      let amount = Math.min(pre.left, h.held_pence);
      if (pre.left > h.held_pence) {
        try {
          await d.setAmount(h.payment_intent_id, pre.left);
          const i = await d.getIntent(h.payment_intent_id);
          if (i.status === 'Authorized' && i.amount.value === pre.left) {
            h = await withTx(pool, ctx, async (c) => {
              await c.query(`update card_hold set held_pence = $2 where id = $1 and status = 'held'`, [h.id, pre.left]);
              return get(c, h.id);
            });
            amount = pre.left;
          } else notice = `The card would not hold more. ${fmt(h.held_pence)} taken from the hold; take the rest the usual way`;
        } catch {
          notice = `The card would not hold more. ${fmt(h.held_pence)} taken from the hold; take the rest the usual way`;
        }
      }
      cap = await withTx(pool, ctx, async (c) => (await c.query<{ id: string; amount_pence: number }>(
        `insert into card_hold_capture (hold_id, order_id, site_id, amount_pence, staff_id) values ($1, $2, app_site(), $3, app_staff()) returning id, amount_pence`,
        [h.id, orderId, amount])).rows[0]!);
    }
    let captureId: string;
    try {
      captureId = (await d.capture(h.payment_intent_id, cap.amount_pence, cap.id)).captureId;
    } catch (err) {
      if (err instanceof HttpError && err.code === 'card_provider_unreachable') {
        throw new HttpError(503, 'card_provider_unreachable', 'Could not reach Dojo. Press Take from hold again: it will not be taken twice');
      }
      await withTx(pool, ctx, (c) => c.query(`update card_hold_capture set status = 'failed', detail = $2 where id = $1 and status = 'started'`,
        [cap!.id, (err instanceof Error ? err.message : 'Dojo refused').slice(0, 200)]));
      throw new HttpError(409, 'capture_failed', 'Dojo would not take the payment from the hold. Take the payment the usual way');
    }
    return withTx(pool, ctx, async (c) => {
      await c.query(`update card_hold_capture set status = 'done', capture_id = $2 where id = $1 and status = 'started'`, [cap!.id, captureId]);
      await c.query(`update card_hold set status = 'taken', captured_pence = $2 where id = $1 and status = 'held'`, [h.id, cap!.amount_pence]);
      await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
         values ($1, app_site(), $2, 'card', $3, $3, $4, app_staff(), app_device()) on conflict (order_id, idempotency_key) do nothing`,
        [orderId, cap!.id, cap!.amount_pence, captureId]);
      return { order: await loadOrder(c, orderId), notice };
    });
  });

  // Rooms checked in now, for charging a bill to a room.
  app.get('/v1/rooms', async (req) => withTx(pool, ctxOf(req), async (c) => ({
    rooms: (await c.query(
      `select o.id, o.table_label as room, o.room_guest as guest,
              exists (select 1 from card_hold h where h.order_id = o.id and h.status = 'held') as card_held
         from guest_order o where o.order_type = 'room' and o.status = 'open' and not o.training
        order by lower(o.table_label)`)).rows,
  })));

  // Charge what is left on a bill to a room, signed by the guest on the till. The sale (with
  // its service charge) stays on this bill; the room bill collects it at check-out.
  app.post('/v1/orders/:id/charge-to-room', { bodyLimit: 256 * 1024 }, async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const b = z.object({
      idempotencyKey: Uuid, roomOrderId: Uuid, amountPence: z.number().int().min(1).max(1_000_000),
      signature: z.string().min(200).max(200_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'The signature did not come through'),
      managerPin: Pin.optional(),
    }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const prior = (await c.query<{ amount_pence: number }>(`select amount_pence from room_charge where id = $1`, [b.idempotencyKey])).rows[0];
      if (prior) {
        if (prior.amount_pence !== b.amountPence) throw new HttpError(409, 'key_reused', 'That request key was already used');
        return loadOrder(c, orderId);
      }
      const held = (await c.query(`select 1 from card_hold where order_id = $1 and status = 'held'`, [b.roomOrderId])).rowCount;
      const approver = held ? null : await opts.managerFor(c, req, b.managerPin);
      await c.query(
        `insert into room_charge (id, from_order_id, room_order_id, site_id, amount_pence, signature, guest, staff_id, approved_by)
         values ($1, $2, $3, app_site(), $4, $5, '', app_staff(), $6)`,
        [b.idempotencyKey, orderId, b.roomOrderId, b.amountPence, b.signature, approver]);
      await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
         values ($1, app_site(), $2, 'room', $3, $3, $4, app_staff(), app_device())`, [orderId, b.idempotencyKey, b.amountPence, b.idempotencyKey]);
      return loadOrder(c, orderId);
    });
  });

  // The guest's signature for a room charge, to show them at check-out.
  app.get('/v1/room-charges/:id/signature', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const r = (await withTx(pool, ctxOf(req), (c) => c.query<{ signature: string }>(`select signature from room_charge where id = $1`, [id]))).rows[0];
    if (!r) throw new HttpError(404, 'not_found', 'Room charge not found');
    return r;
  });

  // Let a hold go without taking it (e.g. the guest paid another way). Manager only.
  app.post('/v1/orders/:id/hold/release', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const b = z.object({ reason: z.string().trim().min(3).max(140), managerPin: Pin.optional() }).strict().parse(req.body);
    const ctx = ctxOf(req);
    const { h, manager } = await withTx(pool, ctx, async (c) => {
      const h = (await c.query<Hold>(`select * from card_hold where order_id = $1 and status = 'held'`, [orderId])).rows[0];
      if (!h) throw new HttpError(409, 'no_hold', 'This bill has no card hold');
      return { h, manager: await opts.managerFor(c, req, b.managerPin) };
    });
    // Once a hold has expired Dojo has already let it go.
    if (new Date(h.expires_at).getTime() > Date.now()) await need().reverse(h.payment_intent_id, `${h.id}-release`);
    return withTx(pool, ctx, async (c) => {
      await c.query(`update card_hold set status = 'released', released_by = $2, release_reason = $3 where id = $1 and status = 'held'`, [h.id, manager, b.reason]);
      return loadOrder(c, orderId);
    });
  });
}

const fmt = (p: number) => `£${(p / 100).toFixed(2)}`;
