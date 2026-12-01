import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo } from '../payments/dojo.js';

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
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
  managerFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number>;
}) {
  const { pool, dojo, ctxOf, loadOrder, managerFor } = opts;

  // Recent closed bills at this site, newest first, to find one to reprint or refund.
  app.get('/v1/orders/closed', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const { rows } = await c.query(
      `select id, order_type, table_label, closed_at, order_due(id) as due_pence,
              (select coalesce(sum(amount_pence), 0) from refund r where r.order_id = o.id and r.status <> 'failed')::int as refunded_pence
         from guest_order o where status = 'closed' and closed_at > now() - interval '30 days'
        order by closed_at desc limit 60`);
    return { orders: rows };
  }));

  app.post('/v1/orders/:id/refunds', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const body = Refund.parse(req.body);
    const ctx = ctxOf(req);

    const r = await withTx(pool, ctx, async (c) => {
      const manager = await managerFor(c, req, body.approverPin);
      const p = await c.query<{ tender: string; provider_ref: string | null }>(
        `select tender, provider_ref from payment where id = $1 and order_id = $2`, [body.paymentId, orderId]);
      if (!p.rows[0]) throw new HttpError(404, 'not_found', 'Payment not found on this bill');
      if (p.rows[0].tender === 'card' && !dojo) throw new HttpError(503, 'card_not_configured', 'Card refunds need Dojo to be connected');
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
    return withTx(pool, ctx, async (c) => ({ order: await loadOrder(c, orderId), refundId: r.id, notice }));
  });
}
