import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { roleAtLeast, type Auth } from '../auth.js';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

const Uuid = z.uuid();
const Pin = z.string().regex(/^\d{4,8}$/);
const Add = z.object({
  ruleId: z.number().int().min(1).max(32767),
  lineId: z.uuid().optional(),
  percentBp: z.number().int().min(1).max(10000).optional(),
  amountPence: z.number().int().min(1).max(100000).optional(),
  note: z.string().trim().min(2).max(120).optional(),
  approverPin: Pin.optional(),
}).strict();
const Remove = z.object({ approverPin: Pin.optional() }).strict();

type Rule = { id: number; name: string; min_role: 'team' | 'supervisor' | 'manager'; active: boolean };
const WHO: Record<string, string> = { team: 'anyone', supervisor: 'a supervisor or manager', manager: 'a manager' };

/**
 * Discounts, comps and staff meals. The till only chooses a rule the managers have set up;
 * the database works out the money, checks who may give it, and journals it.
 */
export function discountRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool; auth: Auth;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
}) {
  const { pool, auth, ctxOf, loadOrder } = opts;

  /** Who is approving: nobody (the signed-in person is enough), or the owner of the PIN. */
  async function approver(c: pg.PoolClient, req: FastifyRequest, rule: Rule, pin: string | undefined): Promise<number | null> {
    const me = req.staff!;
    if (roleAtLeast(me.role, rule.min_role)) return null;
    if (!pin) throw new HttpError(403, 'approval_needed', `${rule.name} needs ${WHO[rule.min_role]} to approve`);
    const a = await auth.staffByPin(c, pin, req.device!.siteId);
    if (!a || a.id === me.id || !roleAtLeast(a.role, rule.min_role)) {
      await c.query(`select journal_app_event('approval.refused', $1)`, [{ path: req.routeOptions.url }]);
      throw new HttpError(403, 'approval_refused', 'That PIN cannot approve this');
    }
    return a.id;
  }

  app.get('/v1/discounts/rules', async (req) => withTx(pool, ctxOf(req), async (c) => ({
    rules: (await c.query(
      `select id, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note
         from discount_rule where active order by sort, name`)).rows,
  })));

  app.post('/v1/orders/:id/discounts', async (req) => {
    const orderId = Uuid.parse((req.params as { id: string }).id);
    const b = Add.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const rule = (await c.query<Rule>(`select id, name, min_role, active from discount_rule where id = $1`, [b.ruleId])).rows[0];
      if (!rule?.active) throw new HttpError(404, 'not_found', 'That discount is not available');
      const by = await approver(c, req, rule, b.approverPin);
      await c.query(
        `insert into order_discount (order_id, site_id, line_id, rule_id, name, kind, percent_bp, amount_pence, note, added_by, approved_by)
         values ($1, app_site(), $2, $3, '', '', $4, $5, $6, app_staff(), $7)`,
        [orderId, b.lineId ?? null, b.ruleId, b.percentBp ?? null, b.amountPence ?? null, b.note ?? null, by]);
      return loadOrder(c, orderId);
    });
  });

  app.post('/v1/orders/:id/discounts/:discountId/remove', async (req) => {
    const p = req.params as { id: string; discountId: string };
    const orderId = Uuid.parse(p.id);
    const id = Uuid.parse(p.discountId);
    const b = Remove.parse(req.body ?? {});
    return withTx(pool, ctxOf(req), async (c) => {
      const rule = (await c.query<Rule>(
        `select r.id, r.name, r.min_role, true as active from order_discount d join discount_rule r on r.id = d.rule_id
          where d.id = $1 and d.order_id = $2 and d.removed_at is null`, [id, orderId])).rows[0];
      if (!rule) throw new HttpError(404, 'not_found', 'Discount not found');
      const by = await approver(c, req, rule, b.approverPin);
      await c.query(`update order_discount set removed_at = now(), removed_approved_by = $2 where id = $1`, [id, by]);
      return loadOrder(c, orderId);
    });
  });
}
