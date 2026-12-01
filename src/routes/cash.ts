import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { roleAtLeast, type Auth } from '../auth.js';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { cashSlip } from '../print/tickets.js';

const Move = z.object({
  idempotencyKey: z.uuid(),
  kind: z.enum(['float', 'lift', 'paid_out']),
  amountPence: z.number().int().min(1).max(1_000_000),
  reason: z.string().trim().min(2).max(120).optional(),
  approverPin: z.string().regex(/^\d{4,8}$/).optional(),
}).strict();

/**
 * Float in, cash lifts and paid outs. A supervisor or manager does it, or approves it with
 * their own PIN; the database checks, journals it and counts it in the cash expected.
 */
export function cashRoutes(app: FastifyInstance, opts: { pool: pg.Pool; auth: Auth; ctxOf: (req: FastifyRequest) => ActorContext }) {
  const { pool, auth, ctxOf } = opts;

  async function period(c: pg.PoolClient) {
    const t = (await c.query(`select cash_position() as t`)).rows[0].t;
    const moves = (await c.query(
      `select m.id, m.kind, m.amount_pence, m.reason, m.at, s.display_name as by_name, a.display_name as approved_name
         from cash_movement m join staff s on s.id = m.staff_id left join staff a on a.id = m.approved_by
        where m.at > period_start(app_site()) order by m.at desc`)).rows;
    return {
      ...t, movements: moves,
    };
  }

  // Only supervisors and managers see the running cash figure, as with the X read.
  app.get('/v1/cash', async (req) => withTx(pool, ctxOf(req), async (c) => {
    if (!roleAtLeast(req.staff!.role, 'supervisor')) throw new HttpError(403, 'not_allowed', 'Cash figures are for supervisors and managers');
    return period(c);
  }));

  app.post('/v1/cash', async (req) => {
    const b = Move.parse(req.body);
    if (b.kind === 'paid_out' && !b.reason) throw new HttpError(400, 'bad_request', 'Say what the cash was spent on');
    return withTx(pool, ctxOf(req), async (c) => {
      const me = req.staff!;
      let approver: number | null = null;
      if (!roleAtLeast(me.role, 'supervisor')) {
        if (!b.approverPin) throw new HttpError(403, 'approval_needed', 'A supervisor or manager needs to approve this');
        const a = await auth.approverByPin(req, b.approverPin);
        if (!a || a.id === me.id || !roleAtLeast(a.role, 'supervisor')) {
          await auth.refused(req);
          throw new HttpError(403, 'approval_refused', 'That PIN cannot approve this');
        }
        approver = a.id;
      }
      // A retried request with the same key is the same movement: never record it twice.
      const prior = (await c.query(`select 1 from cash_movement where site_id = app_site() and idempotency_key = $1`, [b.idempotencyKey])).rowCount;
      if (prior) return { ...(roleAtLeast(me.role, 'supervisor') ? await period(c) : {}), printed: false, repeat: true };
      const m = (await c.query<{ id: string; at: Date }>(
        `insert into cash_movement (kind, amount_pence, reason, approved_by, site_id, staff_id, device_id, idempotency_key)
         values ($1, $2, $3, $4, app_site(), app_staff(), app_device(), $5) returning id, at`,
        [b.kind, b.amountPence, b.reason ?? null, approver, b.idempotencyKey])).rows[0]!;

      // A slip for the cash bag or the receipts pot, if there is a receipt printer.
      let printed = false;
      if (b.kind !== 'float') {
        const pr = (await c.query<{ id: string; language: 'escpos' | 'escpos-impact'; columns: number }>(
          `select p.id, p.language, p.columns from printer p left join device d on d.id = app_device()
            where p.active and p.station = 'receipt' and p.site_id = app_site()
            order by (p.id = d.receipt_printer_id) desc, p.name limit 1`)).rows[0];
        if (pr) {
          const names = (await c.query(`select (select display_name from staff where id = $1) as by, (select display_name from staff where id = $2) as ap`,
            [me.id, approver])).rows[0];
          const site = (await c.query(`select name from site where id = app_site()`)).rows[0].name;
          const body = cashSlip({ site, kind: b.kind, amountPence: b.amountPence, reason: b.reason ?? null, by: names.by, approvedBy: names.ap,
            at: m.at, ref: m.id.slice(0, 8).toUpperCase(), language: pr.language, columns: pr.columns });
          await c.query(`insert into print_job (site_id, printer_id, kind, body) values (app_site(), $1, 'report', $2)`, [pr.id, body]);
          printed = true;
        }
      }
      return { ...(roleAtLeast(me.role, 'supervisor') ? await period(c) : {}), printed };
    });
  });
}
