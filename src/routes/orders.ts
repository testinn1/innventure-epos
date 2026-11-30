import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { roleAtLeast, type Auth } from '../auth.js';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { CardVerifier } from '../payments.js';
import { queueTickets } from '../print/queue.js';

const Uuid = z.uuid();
const Reason = z.string().trim().min(3).max(140);
const Pin = z.string().max(8);

const OpenOrder = z.object({
  orderType: z.enum(['table', 'bar', 'takeaway']),
  tableLabel: z.string().trim().min(1).max(20).optional(),
}).strict();

// Deliberately no price, name or VAT fields: the database decides those.
const AddLine = z.object({
  idempotencyKey: Uuid,
  plu: z.number().int().positive(),
  qty: z.number().int().min(1).max(999),
  course: z.enum(['none', 'drinks', 'small', 'large', 'dessert']).optional(),
  note: z.string().trim().min(1).max(140).optional(),
}).strict();

const VoidLine = z.object({ reason: Reason, approverPin: Pin.optional() }).strict();

const TakePayment = z.object({
  idempotencyKey: Uuid,
  tender: z.enum(['cash', 'card']),
  amountPence: z.number().int().min(1).max(10_000_000),
  tenderedPence: z.number().int().min(1).max(10_000_000).optional(),
  providerRef: z.string().max(100).optional(),
}).strict();

const EditLine = z.object({
  course: z.enum(['none', 'drinks', 'small', 'large', 'dessert']).optional(),
  note: z.string().trim().max(140).optional(),
}).strict().refine((b) => b.course !== undefined || b.note !== undefined, 'nothing to change');

const Away = z.object({ course: z.enum(['small', 'large', 'dessert']).optional() }).strict();
const RemoveService = z.object({ reason: Reason, approverPin: Pin.optional() }).strict();

// Drinks and uncoursed items go as soon as they are sent; food courses wait to be called.
const FOOD_COURSES = ['small', 'large', 'dessert'] as const;
const NEXT_HELD_SQL = `
  select course from order_line
   where order_id = $1 and status = 'active' and sent_at is not null and away_at is null
     and course in ('small', 'large', 'dessert')
   order by array_position(array['small','large','dessert'], course) limit 1`;

const NoSale = z.object({ reason: Reason, approverPin: Pin.optional() }).strict();

function ctxOf(req: FastifyRequest): ActorContext {
  return { siteId: req.device!.siteId, deviceId: req.device!.id, staffId: req.staff!.id };
}

export async function orderRoutes(app: FastifyInstance, opts: { pool: pg.Pool; auth: Auth; cards: CardVerifier }) {
  const { pool, auth, cards } = opts;
  app.addHook('preHandler', auth.staffHook);

  /** Supervisor or above approves by entering their own PIN on the till. */
  async function approverFor(c: pg.PoolClient, req: FastifyRequest, pin: string | undefined): Promise<number | null> {
    const me = req.staff!;
    if (roleAtLeast(me.role, 'supervisor')) return null;
    if (!pin) throw new HttpError(403, 'approval_needed', 'A supervisor or manager needs to approve this');
    const approver = await auth.staffByPin(c, pin, req.device!.siteId);
    if (!approver || approver.id === me.id || !roleAtLeast(approver.role, 'supervisor')) {
      await c.query(`select journal_app_event('approval.refused', $1)`, [{ path: req.routeOptions.url }]);
      throw new HttpError(403, 'approval_refused', 'That PIN cannot approve this');
    }
    return approver.id;
  }

  async function loadOrder(c: pg.PoolClient, id: string) {
    const o = await c.query(
      `select id, order_type, table_label, status, opened_by, opened_at, closed_at, service_charge_bp,
              service_removed_reason, order_lines_total(id) as items_pence, order_service(id) as service_pence,
              order_due(id) as due_pence, order_paid(id) as paid_pence
         from guest_order where id = $1`, [id]);
    if (!o.rows[0]) throw new HttpError(404, 'not_found', 'Order not found');
    const lines = await c.query(
      `select id, plu, name, qty, unit_price_pence, line_total_pence, vat_rate_bp, course, note, status,
              service_charge_exempt, sent_at, away_at,
              added_by, added_at, voided_by, void_approved_by, void_reason
         from order_line where order_id = $1 order by added_at, id`, [id]);
    const payments = await c.query(
      `select id, tender, amount_pence, tendered_pence, tendered_pence - amount_pence as change_pence,
              provider_ref, taken_by, taken_at
         from payment where order_id = $1 order by taken_at, id`, [id]);
    const next = await c.query<{ course: string }>(NEXT_HELD_SQL, [id]);
    return { ...o.rows[0], next_course: next.rows[0]?.course ?? null, lines: lines.rows, payments: payments.rows };
  }

  app.get('/v1/menu', async (req) => {
    const { rows } = await pool.query(
      `select p.plu, coalesce(sp.name_override, p.name) as name,
              coalesce(sp.price_pence, p.master_price_pence) as price_pence, p.default_course as course,
              coalesce(p.category, 'Other') as category, p.measure,
              -- Sizes of the same drink share one till button: the name without its measure.
              case when p.measure is not null and coalesce(sp.name_override, p.name) like '% ' || p.measure
                   then left(coalesce(sp.name_override, p.name), length(coalesce(sp.name_override, p.name)) - length(p.measure) - 1)
                   else coalesce(sp.name_override, p.name) end as base_name,
              coalesce('t' || p.tevalis_product_id,
                       'n' || lower(coalesce(p.category, '')) || '|' || lower(trim(replace(coalesce(sp.name_override, p.name), coalesce(p.measure, ''), '')))) as group_key
         from site_product sp join product p on p.id = sp.product_id
        where sp.site_id = $1 and sp.available and p.active
        order by p.category nulls last, p.name`, [req.device!.siteId]);
    return { items: rows };
  });

  app.post('/v1/orders', async (req) => {
    const body = OpenOrder.parse(req.body);
    if (body.orderType === 'table' && !body.tableLabel) throw new HttpError(400, 'bad_request', 'Choose a table');
    return withTx(pool, ctxOf(req), async (c) => {
      if (body.orderType === 'table') {
        const open = await c.query(`select id from guest_order where status = 'open' and order_type = 'table'
                                     and lower(table_label) = lower($1)`, [body.tableLabel]);
        if (open.rows[0]) throw new HttpError(409, 'table_open', `Table ${body.tableLabel} already has an open bill`);
      }
      const { rows } = await c.query<{ id: string }>(
        `insert into guest_order (site_id, order_type, table_label, opened_by, opened_device)
         values (app_site(), $1, $2, app_staff(), app_device()) returning id`,
        [body.orderType, body.tableLabel ?? null]);
      return loadOrder(c, rows[0]!.id);
    });
  });

  app.get('/v1/me', async (req) => ({
    staff: { id: req.staff!.id, name: req.staff!.name, role: req.staff!.role },
    device: { id: req.device!.id, name: req.device!.name, siteId: req.device!.siteId },
    site: (await pool.query('select code, name from site where id = $1', [req.device!.siteId])).rows[0],
  }));

  app.get('/v1/orders', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const { rows } = await c.query(
      `select id, order_type, table_label, opened_by, opened_at, order_due(id) as due_pence, order_paid(id) as paid_pence
         from guest_order where status = 'open' order by opened_at`);
    return { orders: rows };
  }));

  app.get('/v1/orders/:id', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    return withTx(pool, ctxOf(req), (c) => loadOrder(c, id));
  });

  app.post('/v1/orders/:id/lines', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = AddLine.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const product = await c.query<{ id: string }>(`select id from product where plu = $1`, [body.plu]);
      if (!product.rows[0]) throw new HttpError(404, 'not_found', `PLU ${body.plu} not found`);
      // Safe to retry after a dropped connection: the same key never adds the line twice.
      const ins = await c.query(
        `insert into order_line (order_id, site_id, idempotency_key, product_id, plu, name, qty, unit_price_pence,
                                 vat_code, vat_rate_bp, service_charge_exempt, course, note, added_by, added_device)
         values ($1, app_site(), $2, $3, 0, '', $4, 0, '', 0, false, $5, $6, 0, app_device())
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, product.rows[0].id, body.qty, body.course ?? null, body.note ?? null]);
      if (!ins.rows[0]) {
        const prior = await c.query(`select plu, qty from order_line where order_id = $1 and idempotency_key = $2`,
          [id, body.idempotencyKey]);
        if (prior.rows[0]?.plu !== body.plu || prior.rows[0]?.qty !== body.qty) {
          throw new HttpError(409, 'key_reused', 'That request key was already used for a different item');
        }
      }
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/lines/:lineId/void', async (req) => {
    const { id, lineId } = z.object({ id: Uuid, lineId: Uuid }).parse(req.params);
    const body = VoidLine.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const approver = await approverFor(c, req, body.approverPin);
      const upd = await c.query<{ id: string; sent_at: string | null }>(
        `update order_line set status = 'voided', voided_by = app_staff(), void_approved_by = $3, void_reason = $4
          where id = $2 and order_id = $1 returning id, sent_at`,
        [id, lineId, approver, body.reason]);
      if (!upd.rows[0]) throw new HttpError(404, 'not_found', 'Line not found');
      // Only tell the kitchen about a void if they already have the item.
      if (upd.rows[0].sent_at) await queueTickets(c, id, 'void', [lineId], { reason: body.reason });
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/lines/:lineId', async (req) => {
    const { id, lineId } = z.object({ id: Uuid, lineId: Uuid }).parse(req.params);
    const body = EditLine.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const upd = await c.query(
        `update order_line set course = coalesce($3, course),
                note = case when $4::text is null then note else nullif($4, '') end
          where id = $2 and order_id = $1 and status = 'active' returning id`,
        [id, lineId, body.course ?? null, body.note ?? null]);
      if (!upd.rows[0]) throw new HttpError(404, 'not_found', 'Line not found');
      return loadOrder(c, id);
    });
  });

  // Sends everything not yet sent. Drinks go straight away; the first food course is called
  // straight away if none has been yet, and later courses are held until called.
  app.post('/v1/orders/:id/send', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    return withTx(pool, ctxOf(req), async (c) => {
      const sent = await c.query<{ id: string }>(
        `update order_line set sent_at = now() where order_id = $1 and status = 'active' and sent_at is null returning id`, [id]);
      if (sent.rowCount === 0) throw new HttpError(409, 'nothing_to_send', 'Nothing new to send');
      await c.query(
        `update order_line set away_at = now() where order_id = $1 and status = 'active' and sent_at is not null
            and away_at is null and course in ('drinks', 'none')`, [id]);
      const anyFoodCalled = await c.query(
        `select 1 from order_line where order_id = $1 and away_at is not null and course in ('small','large','dessert') limit 1`, [id]);
      if (!anyFoodCalled.rows[0]) {
        const next = await c.query<{ course: string }>(NEXT_HELD_SQL, [id]);
        if (next.rows[0]) {
          await c.query(`update order_line set away_at = now() where order_id = $1 and status = 'active'
                           and sent_at is not null and away_at is null and course = $2`, [id, next.rows[0].course]);
        }
      }
      await queueTickets(c, id, 'send', sent.rows.map((r) => r.id));
      return loadOrder(c, id);
    });
  });

  // Calls a held course: the next one by default, or the one named.
  app.post('/v1/orders/:id/away', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = Away.parse(req.body ?? {});
    return withTx(pool, ctxOf(req), async (c) => {
      const course = body.course ?? (await c.query<{ course: string }>(NEXT_HELD_SQL, [id])).rows[0]?.course;
      if (!course || !(FOOD_COURSES as readonly string[]).includes(course)) {
        throw new HttpError(409, 'nothing_held', 'No course is waiting to be called');
      }
      const upd = await c.query<{ id: string }>(
        `update order_line set away_at = now() where order_id = $1 and status = 'active'
            and sent_at is not null and away_at is null and course = $2 returning id`, [id, course]);
      if (upd.rowCount === 0) throw new HttpError(409, 'nothing_held', 'That course is not waiting to be called');
      await queueTickets(c, id, 'away', upd.rows.map((r) => r.id), { course });
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/service-charge/remove', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = RemoveService.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const approver = await approverFor(c, req, body.approverPin);
      const upd = await c.query(
        `update guest_order set service_charge_bp = 0, service_removed_approved_by = $2, service_removed_reason = $3
          where id = $1 and service_charge_bp <> 0 returning id`, [id, approver, body.reason]);
      if (!upd.rows[0]) throw new HttpError(409, 'no_service', 'There is no service charge on this bill');
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/payments', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = TakePayment.parse(req.body);
    const tendered = body.tenderedPence ?? body.amountPence;
    if (body.tender === 'card') {
      if (!body.providerRef) throw new HttpError(400, 'bad_request', 'Card payments need the provider reference');
      if (tendered !== body.amountPence) throw new HttpError(400, 'bad_request', 'Card payments cannot give change');
      await cards.verify({ providerRef: body.providerRef, amountPence: body.amountPence, siteId: req.device!.siteId });
    }
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence,
                              provider_ref, taken_by, taken_device)
         values ($1, app_site(), $2, $3, $4, $5, $6, app_staff(), app_device())
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, body.tender, body.amountPence, tendered,
         body.tender === 'card' ? body.providerRef : null]).then(async (ins) => {
          if (ins.rows[0]) return;
          const prior = await c.query(`select tender, amount_pence from payment where order_id = $1 and idempotency_key = $2`,
            [id, body.idempotencyKey]);
          if (prior.rows[0]?.tender !== body.tender || prior.rows[0]?.amount_pence !== body.amountPence) {
            throw new HttpError(409, 'key_reused', 'That request key was already used for a different payment');
          }
        });
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/close', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    return withTx(pool, ctxOf(req), async (c) => {
      const upd = await c.query(`update guest_order set status = 'closed' where id = $1 returning id`, [id]);
      if (!upd.rows[0]) throw new HttpError(404, 'not_found', 'Order not found');
      return loadOrder(c, id);
    });
  });

  // Opening the drawer without a sale always needs a reason and supervisor approval.
  app.post('/v1/drawer/no-sale', async (req) => {
    const body = NoSale.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const approver = await approverFor(c, req, body.approverPin);
      await c.query(`select journal_app_event('drawer.no_sale', $1)`,
        [{ reason: body.reason, approved_by: approver ?? req.staff!.id }]);
      return { open: true };
    });
  });

  // Lets tills warn staff when tickets are not printing.
  app.get('/v1/printers/status', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const printers = (await c.query(
      `select p.id, p.name, p.station,
              count(j.id) filter (where j.status in ('queued', 'claimed'))::int as waiting,
              coalesce(extract(epoch from now() - min(j.created_at) filter (where j.status in ('queued', 'claimed'))), 0)::int as oldest_seconds,
              count(j.id) filter (where j.status = 'failed' and j.created_at > now() - interval '1 hour')::int as failed_last_hour,
              (array_agg(j.error order by j.id desc) filter (where j.error is not null))[1] as last_error
         from printer p left join print_job j on j.printer_id = p.id and j.created_at > now() - interval '12 hours'
        where p.active group by p.id order by p.name`)).rows;
    const hub = (await c.query<{ seconds: number | null }>(
      `select extract(epoch from now() - max(last_seen_at))::int as seconds from device
        where kind = 'hub' and site_id = app_site() and revoked_at is null`)).rows[0];
    return { hubSecondsSinceSeen: hub?.seconds ?? null, printers };
  }));

  app.get('/v1/journal/verify', async (req) => {
    if (!roleAtLeast(req.staff!.role, 'manager')) throw new HttpError(403, 'forbidden', 'Managers only');
    const { rows } = await pool.query<{ broken_at: string | null }>('select journal_verify() as broken_at');
    const brokenAt = rows[0]?.broken_at ?? null;
    return { intact: brokenAt === null, brokenAt };
  });
}
