import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { roleAtLeast, type Auth } from '../auth.js';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { maskEmail, type Mailer } from '../lib/mailer.js';
import { emailReceipt } from '../print/email.js';
import type { ReceiptData } from '../print/tickets.js';

const Uuid = z.uuid();
const Reason = z.string().trim().min(3).max(140);
const Pin = z.string().max(8);
const Allergen = z.string().trim().min(1).max(40).regex(/^[^<>]+$/);

const REFUSALS = ['no_id', 'under_age', 'drunk', 'proxy', 'other'] as const;

/**
 * The till's Functions: allergies on a bill, handing a bill over, moving items and joining
 * tables, reopening a bill, split-bill reminders, sold-out items, alcohol checks and
 * email receipts. The rules themselves are in the database (migration 020).
 */
export function functionRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  auth: Auth;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
  approverFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number | null>;
  managerFor: (c: pg.PoolClient, req: FastifyRequest, pin: string | undefined) => Promise<number>;
  receiptData: (c: pg.PoolClient, id: string) => Promise<Omit<ReceiptData, 'language' | 'columns'>>;
  mailer: Mailer | null;
}) {
  const { pool, ctxOf, loadOrder, managerFor, receiptData, mailer } = opts;
  const idOf = (req: FastifyRequest) => Uuid.parse((req.params as { id: string }).id);

  // ------------------------------------------------------------ allergies

  app.post('/v1/orders/:id/allergies', async (req) => {
    const id = idOf(req);
    const b = z.object({ allergies: z.array(Allergen).max(14) }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const tags = [...new Set(b.allergies.map((a) => a.trim()))].sort();
      const r = await c.query(`update guest_order set allergies = $2 where id = $1 and status = 'open'`, [id, tags]);
      if (!r.rowCount) throw new HttpError(409, 'not_allowed', 'Only open bills can change');
      return loadOrder(c, id);
    });
  });

  // ------------------------------------------------------------ handing a bill to someone else

  app.get('/v1/staff/here', async (req) => withTx(pool, ctxOf(req), async (c) => ({
    staff: (await c.query(
      `select s.id, s.display_name as name from staff s join staff_site ss on ss.staff_id = s.id
        where ss.site_id = app_site() and s.active order by s.display_name`)).rows,
  })));

  app.post('/v1/orders/:id/transfer', async (req) => {
    const id = idOf(req);
    const b = z.object({ staffId: z.number().int().positive() }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const r = await c.query(`update guest_order set server_id = $2 where id = $1 and status = 'open'`, [id, b.staffId]);
      if (!r.rowCount) throw new HttpError(409, 'not_allowed', 'Only open bills can be handed over');
      return loadOrder(c, id);
    });
  });

  // ------------------------------------------------------------ moving items and joining tables

  // Moves items to another bill: an open bill by id, or a table (opening a bill there if it has none).
  app.post('/v1/orders/:id/lines/move', async (req) => {
    const id = idOf(req);
    const b = z.object({
      lineIds: z.array(Uuid).min(1).max(200),
      toOrderId: Uuid.optional(),
      toTable: z.string().trim().min(1).max(20).optional(),
    }).strict().refine((v) => !!v.toOrderId !== !!v.toTable, 'choose where to move them').parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const own = await c.query(`select count(*)::int as n from order_line where order_id = $1 and id = any($2::uuid[])`, [id, b.lineIds]);
      if (own.rows[0].n !== b.lineIds.length) throw new HttpError(409, 'not_allowed', 'Those items are not on this bill');
      let to = b.toOrderId;
      if (!to) {
        const open = await c.query<{ id: string }>(
          `select id from guest_order where status = 'open' and order_type = 'table' and lower(table_label) = lower($1)`, [b.toTable]);
        to = open.rows[0]?.id ?? (await c.query<{ id: string }>(
          `insert into guest_order (site_id, order_type, table_label, opened_by, opened_device)
           values (app_site(), 'table', $1, app_staff(), app_device()) returning id`, [b.toTable])).rows[0]!.id;
      }
      await c.query(`select move_lines($1::uuid[], $2)`, [b.lineIds, to]);
      return { from: await loadOrder(c, id), to: await loadOrder(c, to!) };
    });
  });

  app.post('/v1/orders/:id/merge', async (req) => {
    const id = idOf(req);
    const b = z.object({ intoOrderId: Uuid }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`select merge_orders($1, $2)`, [id, b.intoOrderId]);
      return loadOrder(c, b.intoOrderId);
    });
  });

  // ------------------------------------------------------------ split bills

  // After a guest pays for their own items (or seat), those items are marked so the next
  // guest can't pick them again. This is a reminder only; what is owed comes from the bill.
  app.post('/v1/orders/:id/lines/split-paid', async (req) => {
    const id = idOf(req);
    const b = z.object({ lineIds: z.array(Uuid).min(1).max(200) }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`update order_line set split_paid_at = now()
                      where order_id = $1 and id = any($2::uuid[]) and status = 'active' and split_paid_at is null`, [id, b.lineIds]);
      return loadOrder(c, id);
    });
  });

  // ------------------------------------------------------------ reopening a closed bill

  app.post('/v1/orders/:id/reopen', async (req) => {
    const id = idOf(req);
    const b = z.object({ reason: Reason, managerPin: Pin.optional() }).strict().parse(req.body);
    if (!roleAtLeast(req.staff!.role, 'supervisor')) throw new HttpError(403, 'forbidden', 'Supervisors and managers only');
    return withTx(pool, ctxOf(req), async (c) => {
      const approver = await managerFor(c, req, b.managerPin);
      await c.query(`select reopen_order($1, $2, $3)`, [id, approver === req.staff!.id ? null : approver, b.reason]);
      return loadOrder(c, id);
    });
  });

  // ------------------------------------------------------------ sold out and counts

  app.get('/v1/items/limits', async (req) => withTx(pool, ctxOf(req), async (c) => ({
    limits: (await c.query(
      `select p.plu, coalesce(sp.name_override, p.name) as name, l.remaining, l.until_date, l.set_at, s.display_name as set_by
         from item_limit l join product p on p.id = l.product_id
         left join site_product sp on sp.site_id = l.site_id and sp.product_id = p.id
         join staff s on s.id = l.set_by
        where item_limit_live(l) order by coalesce(sp.name_override, p.name)`)).rows,
  })));

  // Sold out (remaining null), a count of what is left, or back on. "Keep off" lasts until
  // someone puts it back; otherwise it comes back on at the start of the next trading day.
  app.post('/v1/items/limits', async (req) => {
    const b = z.object({
      plu: z.number().int().positive(),
      action: z.enum(['sold_out', 'count', 'back_on']),
      remaining: z.number().int().min(0).max(9999).optional(),
      keepOff: z.boolean().default(false),
    }).strict().refine((v) => v.action !== 'count' || v.remaining !== undefined, 'how many are left?').parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const p = (await c.query<{ id: string }>(
        `select p.id from product p join site_product sp on sp.product_id = p.id and sp.site_id = app_site() where p.plu = $1`, [b.plu])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'This site does not sell that item');
      if (b.action === 'back_on') {
        await c.query(`update item_limit set cleared = true where site_id = app_site() and product_id = $1 and not cleared`, [p.id]);
      } else {
        await c.query(
          `insert into item_limit (site_id, product_id, remaining, until_date, cleared, set_by)
           values (app_site(), $1, $2, case when $3 then null else trading_date() end, false, app_staff())
           on conflict (site_id, product_id) do update set remaining = excluded.remaining, until_date = excluded.until_date, cleared = false`,
          [p.id, b.action === 'count' ? b.remaining : null, b.keepOff]);
      }
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ alcohol

  // A manager allows alcohol on this bill outside licensed hours (a private function, say).
  app.post('/v1/orders/:id/licence-override', async (req) => {
    const id = idOf(req);
    const b = z.object({ reason: Reason, managerPin: Pin.optional() }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const manager = await managerFor(c, req, b.managerPin);
      const r = await c.query(`update guest_order set licence_override_by = $2, licence_override_reason = $3
                                where id = $1 and status = 'open' and licence_override_by is null`, [id, manager, b.reason]);
      if (!r.rowCount) throw new HttpError(409, 'not_allowed', 'This bill is closed or already allowed');
      return loadOrder(c, id);
    });
  });

  // Challenge 25: the person serving confirms they have checked.
  app.post('/v1/orders/:id/age-checked', async (req) => {
    const id = idOf(req);
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`update guest_order set age_checked_by = app_staff() where id = $1 and status = 'open' and age_checked_by is null`, [id]);
      return loadOrder(c, id);
    });
  });

  app.post('/v1/refusals', async (req) => {
    const b = z.object({ reason: z.enum(REFUSALS), note: z.string().trim().max(200).optional() }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`insert into refusal (site_id, staff_id, device_id, reason, note) values (app_site(), app_staff(), app_device(), $1, $2)`,
        [b.reason, b.note || null]);
      return { ok: true };
    });
  });

  app.get('/v1/refusals', async (req) => {
    if (!roleAtLeast(req.staff!.role, 'supervisor')) throw new HttpError(403, 'forbidden', 'Supervisors and managers only');
    return withTx(pool, ctxOf(req), async (c) => ({
      refusals: (await c.query(
        `select r.at, r.reason, r.note, s.display_name as staff from refusal r join staff s on s.id = r.staff_id
          order by r.at desc limit 50`)).rows,
    }));
  });

  // ------------------------------------------------------------ email receipts

  app.post('/v1/orders/:id/email', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const id = idOf(req);
    const b = z.object({ email: z.string().trim().toLowerCase().max(120).pipe(z.email()) }).strict().parse(req.body);
    if (!mailer) throw new HttpError(503, 'email_not_configured', 'Email receipts are not set up yet');
    if (/[\r\n]/.test(b.email)) throw new HttpError(400, 'bad_request', 'That is not an email address');
    const { receiptId, message } = await withTx(pool, ctxOf(req), async (c) => {
      const data = await receiptData(c, id);
      if (data.training) throw new HttpError(409, 'training', 'Training bills cannot be emailed');
      if (!data.final) throw new HttpError(409, 'not_closed', 'Email the receipt once the bill is paid');
      const row = await c.query<{ id: string }>(
        `insert into email_receipt (order_id, site_id, to_masked, sent_by) values ($1, app_site(), $2, app_staff()) returning id`,
        [id, maskEmail(b.email)]);
      return { receiptId: row.rows[0]!.id, message: emailReceipt(data) };
    });
    try {
      if (mailer.sendReceipt) await mailer.sendReceipt(id, b.email);
      else await mailer.send(b.email, message.subject, message.text, message.html);
      await withTx(pool, ctxOf(req), (c) => c.query(`update email_receipt set status = 'sent', sent_at = now() where id = $1`, [receiptId]));
      return { sent: true };
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g, ' ').slice(0, 300);
      req.log.warn({ err: msg }, 'email receipt failed');
      await withTx(pool, ctxOf(req), (c) => c.query(`update email_receipt set status = 'failed', error = $2 where id = $1`, [receiptId, msg]));
      throw new HttpError(502, 'email_failed', 'The receipt could not be sent. Check the address, or print it instead.');
    }
  });
}
