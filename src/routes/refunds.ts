import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { roleAtLeast } from '../auth.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo } from '../payments/dojo.js';
import type { Leat } from '../integrations/leat.js';
import { leatRefund } from './leat.js';

const Uuid = z.uuid();
const Refund = z.object({
  // Sent again with a retried request: the same key never refunds twice.
  idempotencyKey: z.uuid(),
  paymentId: z.uuid(),
  amountPence: z.number().int().min(1).max(10_000_000),
  reason: z.string().trim().min(3).max(200),
  approverPin: z.string().regex(/^\d{4,8}$/).optional(),
}).strict();

/**
 * Refunds on closed bills. Always approved by a manager (their own PIN), never more than was
 * paid on that payment, card refunds go back to the same card through Dojo. Every refund is
 * journaled and shown on the X and Z reads.
 */
export function refundRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  dojo: Dojo | null;
  leat?: Leat | null;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
  managerFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number>;
}) {
  const { pool, dojo, ctxOf, loadOrder, managerFor } = opts;
  const leat = opts.leat ?? null;

  const senior = (req: FastifyRequest) => {
    if (!roleAtLeast(req.staff!.role, 'supervisor')) throw new HttpError(403, 'not_allowed', 'Past bills are for supervisors and managers');
  };

  // Recent closed bills at this site, newest first, to reprint or refund (supervisors and up).
  app.get('/v1/orders/closed', async (req) => withTx(pool, ctxOf(req), async (c) => {
    senior(req);
    const { rows } = await c.query(
      `select id, order_type, table_label, closed_at, order_due(id) as due_pence, bill_no,
              (select code from site where site.id = o.site_id) || '-' || bill_no as bill_ref,
              (select coalesce(sum(amount_pence), 0) from refund r where r.order_id = o.id and r.status <> 'failed')::int as refunded_pence
         from guest_order o where status = 'closed' and closed_at > now() - interval '30 days'
        order by closed_at desc limit 60`);
    return { orders: rows };
  }));

  // Find any bill at this site, from any time: by bill number, or by date range. For looking
  // up and reprinting only; refunds stay on recent bills.
  app.get('/v1/bills', async (req) => {
    const q = z.object({
      ref: z.string().trim().max(30).optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
    }).parse(req.query);
    return withTx(pool, ctxOf(req), async (c) => {
      senior(req);
      let no: number | null = null;
      if (q.ref) {
        const m = /^(?:([A-Za-z]{2,10})-)?#?(\d{1,9})$/.exec(q.ref.replace(/\s+/g, ''));
        if (!m) throw new HttpError(400, 'bad_request', 'Type a bill number like RUSTY-1042 or 1042');
        const code = (await c.query<{ code: string }>(`select code from site where id = app_site()`)).rows[0]!.code;
        if (m[1] && m[1].toUpperCase() !== code) throw new HttpError(404, 'not_found', `That bill is from another site (this till is ${code})`);
        no = Number(m[2]);
      }
      if (no === null && (!q.from || !q.to)) throw new HttpError(400, 'bad_request', 'Give a bill number or a date range');
      if (q.from && q.to && q.from > q.to) throw new HttpError(400, 'bad_request', 'The start date is after the end date');
      const { rows } = await c.query(
        `select o.id, o.order_type, o.table_label, o.status, o.opened_at, o.closed_at, o.bill_no,
                s.code || '-' || o.bill_no as bill_ref, order_due(o.id) as due_pence, order_paid(o.id) as paid_pence,
                (select string_agg(distinct tender, ' + ') from payment p where p.order_id = o.id) as tenders
           from guest_order o join site s on s.id = o.site_id
          where ($1::int is null or o.bill_no = $1)
            and ($2::date is null or o.opened_at >= ($2::date)::timestamp at time zone 'Europe/London')
            and ($3::date is null or o.opened_at < ($3::date + 1)::timestamp at time zone 'Europe/London')
          order by o.opened_at desc limit 200`, [no, q.from ?? null, q.to ?? null]);
      return { bills: rows, more: rows.length === 200 };
    });
  });

  app.post('/v1/orders/:id/refunds', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const body = Refund.parse(req.body);
    const ctx = ctxOf(req);

    const r = await withTx(pool, ctx, async (c) => {
      const manager = await managerFor(c, req, body.approverPin);
      const p = await c.query<{ tender: string; provider_ref: string | null }>(
        `select tender, payment_card_intent(id) as provider_ref from payment where id = $1 and order_id = $2`, [body.paymentId, orderId]);
      if (!p.rows[0]) throw new HttpError(404, 'not_found', 'Payment not found on this bill');
      const age = (await c.query<{ old: boolean }>(`select closed_at < now() - interval '30 days' as old from guest_order where id = $1`, [orderId])).rows[0];
      if (age?.old) throw new HttpError(409, 'too_old', 'Refunds are for bills from the last 30 days. Older bills can be looked up and reprinted only');
      if (p.rows[0].tender === 'card' && !dojo) throw new HttpError(503, 'card_not_configured', 'Card refunds need Dojo to be connected');
      if ((p.rows[0].tender === 'giftcard' || p.rows[0].tender === 'prepaid') && !leat) throw new HttpError(503, 'leat_not_configured', 'Gift card and prepaid refunds need Leat to be connected');
      const prior = (await c.query<{ id: string; status: string; payment_id: string; amount_pence: number }>(
        `select id, status, payment_id, amount_pence from refund where order_id = $1 and idempotency_key = $2`, [orderId, body.idempotencyKey])).rows[0];
      if (prior) {
        if (prior.payment_id !== body.paymentId || prior.amount_pence !== body.amountPence) {
          throw new HttpError(409, 'key_reused', 'That request key was already used for a different refund');
        }
        return { ...prior, tender: p.rows[0].tender, intent: p.rows[0].provider_ref, repeat: true };
      }
      const ins = await c.query<{ id: string; status: string }>(
        `insert into refund (order_id, payment_id, site_id, tender, amount_pence, reason, requested_by, approved_by, device_id, status, idempotency_key)
         values ($1, $2, app_site(), 'cash', $3, $4, app_staff(), $5, app_device(), 'done', $6)
         on conflict (order_id, idempotency_key) where idempotency_key is not null do nothing returning id, status`,
        [orderId, body.paymentId, body.amountPence, body.reason, manager, body.idempotencyKey]);
      if (!ins.rows[0]) {
        // The same request arrived twice at once; the other one made the refund.
        const other = (await c.query<{ id: string; status: string }>(
          `select id, status from refund where order_id = $1 and idempotency_key = $2`, [orderId, body.idempotencyKey])).rows[0]!;
        return { ...other, tender: p.rows[0].tender, intent: p.rows[0].provider_ref, repeat: true };
      }
      return { ...ins.rows[0]!, tender: p.rows[0].tender, intent: p.rows[0].provider_ref, repeat: false };
    });

    let notice: string | undefined;
    if (r.tender === 'card' && !r.repeat) {
      // Back to the same card through Dojo. The refund row exists first (pending), so if
      // anything goes wrong after Dojo has refunded, there is still a record to reconcile.
      try {
        const res = await dojo!.refund(r.intent!, body.amountPence, r.id, body.reason);
        await withTx(pool, ctx, (c) => c.query(
          `update refund set status = 'done', provider_refund_id = $2 where id = $1 and status = 'pending'`, [r.id, res.refundId]));
      } catch (err) {
        const msg = err instanceof HttpError ? err.message : 'Dojo did not accept the refund';
        await withTx(pool, ctx, (c) => c.query(
          `update refund set status = 'failed', detail = $2 where id = $1 and status = 'pending'`, [r.id, msg.slice(0, 200)]));
        notice = `Card refund failed: ${msg}`;
      }
    }
    if ((r.tender === 'giftcard' || r.tender === 'prepaid') && !r.repeat) {
      // Back onto the same Leat gift card or prepaid balance.
      try {
        const tx = await withTx(pool, ctx, (c) => leatRefund(c, leat!, body.paymentId, body.amountPence));
        await withTx(pool, ctx, (c) => c.query(
          `update refund set status = 'done', provider_refund_id = $2 where id = $1 and status = 'pending'`, [r.id, tx]));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Leat did not accept the refund';
        await withTx(pool, ctx, (c) => c.query(
          `update refund set status = 'failed', detail = $2 where id = $1 and status = 'pending'`, [r.id, msg.slice(0, 200)]));
        notice = `${r.tender === 'giftcard' ? 'Gift card' : 'Prepaid'} refund failed: ${msg}`;
      }
    }
    return withTx(pool, ctx, async (c) => ({ order: await loadOrder(c, orderId), refundId: r.id, notice }));
  });
}
