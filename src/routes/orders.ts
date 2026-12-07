import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { roleAtLeast, type Auth } from '../auth.js';
import { everyLocked, withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Dojo } from '../payments/dojo.js';
import { cardRoutes } from './cards.js';
import { refundRoutes } from './refunds.js';
import { discountRoutes } from './discounts.js';
import { cashRoutes } from './cash.js';
import { tableRoutes } from './tables.js';
import { functionRoutes } from './functions.js';
import { leatRoutes } from './leat.js';
import { holdRoutes } from './holds.js';
import type { Leat } from '../integrations/leat.js';
import type { Mailer } from '../lib/mailer.js';
import { readBarcode } from '../lib/barcode.js';
import { queueTickets } from '../print/queue.js';
import { readTicket, receiptTicket, type ReceiptData } from '../print/tickets.js';
import { emailReceipt } from '../print/email.js';
import type { ReceiptMessage } from './proxy.js';

const Uuid = z.uuid();
const Reason = z.string().trim().min(3).max(140);
const Pin = z.string().max(8);

const OpenOrder = z.object({
  orderType: z.enum(['table', 'bar', 'takeaway']),
  tableLabel: z.string().trim().min(1).max(20).optional(),
  covers: z.number().int().min(1).max(99).optional(),
}).strict();

// Deliberately no price, name or VAT fields: the database decides those.
const AddLine = z.object({
  idempotencyKey: Uuid,
  plu: z.number().int().positive(),
  qty: z.number().int().min(1).max(999),
  course: z.enum(['none', 'drinks', 'small', 'large', 'dessert']).optional(),
  note: z.string().trim().min(1).max(140).optional(),
  // Weighed items typed in by hand (scanned labels use /scan).
  weightG: z.number().int().min(1).max(50000).optional(),
  // Chosen options (cooking, sauces, sides); the database checks them and adds their prices.
  modifierIds: z.array(z.number().int().positive()).max(20).optional(),
  // Items whose price is typed on the till (e.g. accommodation): the database checks the limit.
  pricePence: z.number().int().min(1).max(1_000_000).optional(),
}).strict();
const Scan = z.object({ idempotencyKey: Uuid, code: z.string().trim().min(8).max(14) }).strict();

const VoidLine = z.object({ reason: Reason, approverPin: Pin.optional() }).strict();

const TakePayment = z.object({
  idempotencyKey: Uuid,
  // Card payments only come from the card machine flow (routes/cards.ts).
  tender: z.literal('cash'),
  amountPence: z.number().int().min(1).max(10_000_000),
  tenderedPence: z.number().int().min(1).max(10_000_000).optional(),
}).strict();

const EditLine = z.object({
  course: z.enum(['none', 'drinks', 'small', 'large', 'dessert']).optional(),
  note: z.string().trim().max(140).optional(),
  seat: z.number().int().min(1).max(99).nullable().optional(),
}).strict().refine((b) => b.course !== undefined || b.note !== undefined || b.seat !== undefined, 'nothing to change');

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

export async function orderRoutes(app: FastifyInstance, opts: { pool: pg.Pool; auth: Auth; dojo: Dojo | null; mailer?: Mailer | null; leat?: Leat | null; cardTestMode: boolean; cardCheckSeconds: number; hooks?: { cardSweep?: (idle?: number) => Promise<number>; receiptMessage?: ReceiptMessage } }) {
  const { pool, auth, dojo } = opts;
  app.addHook('preHandler', auth.staffHook);

  /** Supervisor or above approves by entering their own PIN on the till. */
  async function approverFor(c: pg.PoolClient, req: FastifyRequest, pin: string | undefined): Promise<number | null> {
    const me = req.staff!;
    if (roleAtLeast(me.role, 'supervisor')) return null;
    if (!pin) throw new HttpError(403, 'approval_needed', 'A supervisor or manager needs to approve this');
    const approver = await auth.approverByPin(req, pin);
    if (!approver || approver.id === me.id || !roleAtLeast(approver.role, 'supervisor')) {
      await auth.refused(req);
      throw new HttpError(403, 'approval_refused', 'That PIN cannot approve this');
    }
    return approver.id;
  }

  /** Refunds and confirming card payments by hand need a manager: the signed-in one, or their PIN. */
  async function managerFor(c: pg.PoolClient, req: FastifyRequest, pin: string | undefined): Promise<number> {
    const me = req.staff!;
    if (roleAtLeast(me.role, 'manager')) return me.id;
    if (!pin) throw new HttpError(403, 'approval_needed', 'A manager needs to approve this');
    const approver = await auth.approverByPin(req, pin);
    if (!approver || approver.id === me.id || !roleAtLeast(approver.role, 'manager')) {
      await auth.refused(req);
      throw new HttpError(403, 'approval_refused', 'That PIN cannot approve this');
    }
    return approver.id;
  }

  async function loadOrder(c: pg.PoolClient, id: string) {
    const o = await c.query(
      `select id, order_type, table_label, covers, status, opened_by, opened_at, closed_at, service_charge_bp, bill_no,
              allergies, training, leat_contact_uuid, leat_contact_label, room_guest, room_booking_ref, licence_override_by, licence_override_reason, age_checked_by,
              coalesce(server_id, opened_by) as server_id,
              (select display_name from staff where staff.id = coalesce(guest_order.server_id, guest_order.opened_by)) as server_name,
              (select code from site where site.id = guest_order.site_id) || '-' || bill_no as bill_ref,
              service_removed_reason, order_lines_total(id) as items_pence, order_service(id) as service_pence,
              order_discount_total(id) as discount_pence, order_due(id) as due_pence, order_paid(id) as paid_pence
         from guest_order where id = $1`, [id]);
    if (!o.rows[0]) throw new HttpError(404, 'not_found', 'Order not found');
    const lines = await c.query(
      `select id, plu, name, qty, unit_price_pence, line_total_pence, vat_rate_bp, course, note, status,
              service_charge_exempt, sent_at, away_at, weight_g, weight_source, price_per_kg_pence, scan_code,
              seat, split_paid_at, modifiers, modifier_pence,
              added_by, added_at, voided_by, void_approved_by, void_reason,
              coalesce(a.discount, 0) as discount_pence, coalesce(a.net, 0) as net_pence
         from order_line left join order_line_amounts($1) a on a.line_id = order_line.id
        where order_id = $1 order by added_at, id`, [id]);
    const discounts = await c.query(
      `select d.id, d.name, d.kind, d.line_id, d.percent_bp, d.amount_pence, d.note, d.added_by, d.approved_by, d.added_at,
              case when d.line_id is null then null else (select a.discount from order_line_amounts($1) a where a.line_id = d.line_id) end as line_discount_pence
         from order_discount d where d.order_id = $1 and d.removed_at is null order by d.added_at`, [id]);
    const payments = await c.query(
      `select id, tender, amount_pence, tendered_pence, tendered_pence - amount_pence as change_pence,
              provider_ref, gratuity_pence, taken_by, taken_at, paid_via, card_last4, card_ref,
              (select coalesce(sum(amount_pence), 0) from refund r where r.payment_id = payment.id and r.status <> 'failed')::int as refunded_pence
         from payment where order_id = $1 order by taken_at, id`, [id]);
    const refunds = await c.query(
      `select id, payment_id, tender, amount_pence, reason, status, detail, approved_by, created_at
         from refund where order_id = $1 order by created_at`, [id]);
    const next = await c.query<{ course: string }>(NEXT_HELD_SQL, [id]);
    const elsewhere = (await c.query<{ n: number }>(`select order_elsewhere_left($1) as n`, [id])).rows[0]!.n;
    const hold = (await c.query(
      `select id, status, asked_pence, held_pence, captured_pence, expires_at from card_hold where order_id = $1
        order by created_at desc limit 1`, [id])).rows[0] ?? null;
    const roomCharges = (await c.query(
      `select rc.id, rc.amount_pence, rc.created_at, s.code || '-' || f.bill_no as bill_ref,
              coalesce(f.table_label, initcap(f.order_type)) as from_label, f.order_type as from_type
         from room_charge rc join guest_order f on f.id = rc.from_order_id join site s on s.id = f.site_id
        where rc.room_order_id = $1 order by rc.created_at`, [id])).rows;
    const chargedTo = (await c.query(
      `select rc.room_order_id, r.table_label as room from room_charge rc join guest_order r on r.id = rc.room_order_id
        where rc.from_order_id = $1 order by rc.created_at limit 1`, [id])).rows[0] ?? null;
    return { ...o.rows[0], elsewhere_left_pence: elsewhere, hold, room_charges: roomCharges, charged_to_room: chargedTo?.room ?? null, next_course: next.rows[0]?.course ?? null, lines: lines.rows, payments: payments.rows, refunds: refunds.rows, discounts: discounts.rows };
  }

  const cards = cardRoutes(app, { pool, dojo, ctxOf, loadOrder, managerFor });
  refundRoutes(app, { pool, dojo, leat: opts.leat ?? null, ctxOf, loadOrder, managerFor });
  leatRoutes(app, { pool, leat: opts.leat ?? null, ctxOf, loadOrder });
  holdRoutes(app, { pool, dojo, ctxOf, loadOrder, managerFor });
  discountRoutes(app, { pool, auth, ctxOf, loadOrder });
  cashRoutes(app, { pool, auth, ctxOf });
  tableRoutes(app, { pool, ctxOf, loadOrder });
  functionRoutes(app, { pool, auth, ctxOf, loadOrder, approverFor, managerFor, receiptData, mailer: opts.mailer ?? null });

  // A scanned barcode: a scale label (product and weight) or a packaged item's own barcode.
  app.post('/v1/orders/:id/scan', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = Scan.parse(req.body);
    const read = readBarcode(body.code);
    if ('error' in read) throw new HttpError(400, 'bad_barcode', read.error);
    return withTx(pool, ctxOf(req), async (c) => {
      // A product's own barcode wins, even if it looks like a scale label.
      let p = (await c.query<{ id: string; plu: number; name: string; sold_by_weight: boolean }>(
        `select id, plu, name, sold_by_weight from product where barcode = $1 and active`, [read.code])).rows[0];
      let grams: number | null = null;
      if (!p && read.kind === 'weighed') {
        p = (await c.query<{ id: string; plu: number; name: string; sold_by_weight: boolean }>(
          `select id, plu, name, sold_by_weight from product where plu = $1 and active`, [read.plu])).rows[0];
        if (!p) throw new HttpError(404, 'not_found', `The scale label is for PLU ${read.plu}, which is not on the tills`);
        if (!p.sold_by_weight) throw new HttpError(409, 'not_weighed', `${p.name} is not set up to sell by weight`);
        grams = read.grams;
      }
      if (!p) throw new HttpError(404, 'not_found', 'No product has that barcode');
      if (p.sold_by_weight && grams === null) throw new HttpError(409, 'needs_weight', `${p.name} is sold by weight: scan its scale label`);
      const dup = (await c.query(`select 1 from order_line where order_id = $1 and scan_code = $2 and status = 'active'`, [id, read.code])).rowCount;
      await c.query(
        `insert into order_line (order_id, site_id, idempotency_key, product_id, plu, name, qty, unit_price_pence,
                                 vat_code, vat_rate_bp, service_charge_exempt, added_by, added_device,
                                 weight_g, weight_source, scan_code)
         values ($1, app_site(), $2, $3, 0, '', 1, 0, '', 0, false, 0, app_device(), $4, $5, $6)
         on conflict (order_id, idempotency_key) do nothing`,
        [id, body.idempotencyKey, p.id, grams, grams ? 'scale' : null, grams ? read.code : (read.code.length >= 8 ? read.code : null)]);
      const order = await loadOrder(c, id);
      // The same label twice is usually a double scan; the till asks before keeping both.
      return { ...(order as object), scanned: { name: p.name, grams, duplicate: !!dup } };
    });
  });

  // If a till is closed mid-payment, the server still finds out from Dojo.
  if (dojo && opts.cardCheckSeconds > 0) {
    const job = everyLocked(pool, 'Card check', opts.cardCheckSeconds * 1000, () => cards.sweep(app.log), (o, msg) => app.log.warn(o, msg));
    app.addHook('onClose', async () => job.stop());
  }
  if (opts.hooks) {
    opts.hooks.cardSweep = (idle) => cards.sweep(app.log, idle);
    // For a site server's email receipts: built here from the cloud's own copy of the bill.
    opts.hooks.receiptMessage = (ctx, orderId) => withTx(pool, ctx, async (c) => {
      const found = await c.query(`select 1 from guest_order where id = $1`, [orderId]);
      if (!found.rowCount) throw new HttpError(404, 'not_found', 'That bill has not reached the cloud yet. Try again in a moment');
      const data = await receiptData(c, orderId);
      if (data.training) throw new HttpError(409, 'training', 'Training bills cannot be emailed');
      if (!data.final) throw new HttpError(409, 'not_closed', 'Email the receipt once the bill is paid');
      return emailReceipt(data);
    });
  }

  app.get('/v1/menu', async (req) => {
    const { rows } = await pool.query(
      `select p.plu, coalesce(sp.name_override, p.name) as name,
              coalesce(sp.price_pence, p.master_price_pence) as price_pence, p.default_course as course,
              coalesce(p.category, 'Other') as category, p.measure, p.sold_by_weight, p.alcohol,
              p.open_price, p.open_price_max_pence, p.accommodation,
              coalesce((select array_agg(pmg.group_id order by pmg.sort, pmg.group_id) from product_modifier_group pmg
                          join modifier_group mg on mg.id = pmg.group_id and mg.active where pmg.product_id = p.id), '{}') as modifier_groups,
              (select jsonb_build_object('contains', pa.contains, 'may_contain', pa.may_contain, 'missing', pa.missing, 'free_from', pa.does_not_contain,
                      'vegetarian', pa.vegetarian, 'vegan', pa.vegan) from product_allergen pa where pa.plu = p.plu) as allergens,
              -- Sizes of the same drink share one till button: the name without its measure.
              case when p.measure is not null and coalesce(sp.name_override, p.name) like '% ' || p.measure
                   then left(coalesce(sp.name_override, p.name), length(coalesce(sp.name_override, p.name)) - length(p.measure) - 1)
                   else coalesce(sp.name_override, p.name) end as base_name,
              coalesce('t' || p.tevalis_product_id,
                       'n' || lower(coalesce(p.category, '')) || '|' || lower(trim(replace(coalesce(sp.name_override, p.name), coalesce(p.measure, ''), '')))) as group_key
         from site_product sp join product p on p.id = sp.product_id
        where sp.site_id = $1 and sp.available and p.active
        order by p.category nulls last, p.name`, [req.device!.siteId]);
    // The site's till layout, if it has one: pages of buttons in fixed places. Buttons for
    // products this site does not sell are left out; prices always come from the site.
    const lay = (await pool.query<{ id: number; name: string; cols: number; rows: number }>(
      `select l.id, l.name, l.cols, l.rows from site s join till_layout l on l.id = s.till_layout_id where s.id = $1`, [req.device!.siteId])).rows[0];
    let layout = null;
    if (lay) {
      const sold = new Set(rows.map((r) => r.plu));
      const pages = (await pool.query(
        `select p.id, p.name, p.section, p.colour, coalesce(json_agg(json_build_object('pos', b.pos, 'plu', b.plu, 'label', b.label, 'colour', b.colour)
                  order by b.pos) filter (where b.id is not null), '[]') as buttons
           from till_layout_page p left join till_layout_button b on b.page_id = p.id
          where p.layout_id = $1 group by p.id order by p.sort, p.id`, [lay.id])).rows;
      layout = { ...lay, pages: pages.map((pg) => ({ ...pg, buttons: (pg.buttons as { plu: number }[]).filter((b) => sold.has(b.plu)) })) };
    }
    // Options (cooking, sauces, sides) and quick notes, and what has sold out today.
    const groups = (await pool.query(
      `select g.id, g.name, g.min_choices, g.max_choices,
              coalesce(json_agg(json_build_object('id', o.id, 'name', o.name, 'price_pence', o.price_pence) order by o.sort, o.id)
                         filter (where o.id is not null), '[]') as options
         from modifier_group g left join modifier_option o on o.group_id = g.id and o.active
        where g.active group by g.id order by g.id`)).rows;
    const notes = (await pool.query(`select applies_to, text from preset_note where active order by applies_to, sort, id`)).rows;
    const limits = await withTx(pool, ctxOf(req), async (c) => (await c.query(
      `select p.plu, l.remaining, l.until_date from item_limit l join product p on p.id = l.product_id
        where item_limit_live(l)`)).rows);
    const alcoholNow = (await pool.query<{ ok: boolean }>(`select alcohol_allowed_now($1) as ok`, [req.device!.siteId])).rows[0]?.ok ?? true;
    return { items: rows, layout, modifierGroups: groups, notes, limits, alcoholAllowedNow: alcoholNow };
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
        `insert into guest_order (site_id, order_type, table_label, covers, opened_by, opened_device)
         values (app_site(), $1, $2, $3, app_staff(), app_device()) returning id`,
        [body.orderType, body.tableLabel ?? null, body.covers ?? null]);
      return loadOrder(c, rows[0]!.id);
    });
  });

  app.get('/v1/me', async (req) => ({
    staff: { id: req.staff!.id, name: req.staff!.name, role: req.staff!.role },
    device: { id: req.device!.id, name: req.device!.name, siteId: req.device!.siteId },
    site: (await pool.query('select code, name, challenge25, service_removal_pin from site where id = $1', [req.device!.siteId])).rows[0],
    training: (await pool.query<{ training: boolean }>('select training from device where id = $1', [req.device!.id])).rows[0]?.training ?? false,
    email: !!opts.mailer,
    // Leat buttons show only when Leat is connected and this site is linked to a Leat shop.
    leat: !!opts.leat && !!(await pool.query('select leat_shop_uuid from site where id = $1', [req.device!.siteId])).rows[0]?.leat_shop_uuid,
    card: await withTx(pool, ctxOf(req), async (c) => ({
      // The till shows "Card machine" only when Dojo is connected and this till has a machine.
      available: !!dojo && !!(await c.query(`select dojo_terminal_id from device where id = app_device()`)).rows[0]?.dojo_terminal_id,
      testMode: opts.cardTestMode,
    })),
  }));

  app.get('/v1/orders', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const { rows } = await c.query(
      `select id, order_type, table_label, room_guest, opened_by, opened_at, order_due(id) as due_pence, order_paid(id) as paid_pence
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
                                 vat_code, vat_rate_bp, service_charge_exempt, course, note, added_by, added_device,
                                 weight_g, weight_source, modifier_ids, typed_price_pence)
         values ($1, app_site(), $2, $3, 0, '', $4, 0, '', 0, false, $5, $6, 0, app_device(), $7, $8, $9, $10)
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, product.rows[0].id, body.qty, body.course ?? null, body.note ?? null,
         body.weightG ?? null, body.weightG ? 'typed' : null, body.modifierIds ?? [], body.pricePence ?? null]);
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
                note = case when $4::text is null then note else nullif($4, '') end,
                seat = case when $5 then $6::smallint else seat end
          where id = $2 and order_id = $1 and status = 'active' returning id`,
        [id, lineId, body.course ?? null, body.note ?? null, body.seat !== undefined, body.seat ?? null]);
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
      // Each site chooses whether removing service charge needs a supervisor's PIN.
      const needsPin = (await c.query<{ p: boolean }>(`select service_removal_pin as p from site where id = app_site()`)).rows[0]?.p ?? true;
      const approver = needsPin ? await approverFor(c, req, body.approverPin) : null;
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
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence,
                              provider_ref, taken_by, taken_device)
         values ($1, app_site(), $2, $3, $4, $5, $6, app_staff(), app_device())
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, body.tender, body.amountPence, tendered, null]).then(async (ins) => {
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

  // A stay already paid to Booking.com, Expedia, eviivo online or by bank transfer: the sale is
  // recorded (IndiCater, reports) with no money in the till. Supervisor or above.
  app.post('/v1/orders/:id/payments/elsewhere', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = z.object({
      idempotencyKey: Uuid, amountPence: z.number().int().min(1).max(1_000_000),
      via: z.enum(['booking_com', 'expedia', 'eviivo', 'bank_transfer', 'other']),
      reference: z.string().trim().min(3).max(60).regex(/^[\w ./#-]+$/, 'Letters, numbers and - / # . only'),
      approverPin: Pin.optional(),
    }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const approver = await approverFor(c, req, body.approverPin);
      const ins = await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, paid_via, approved_by, taken_by, taken_device)
         values ($1, app_site(), $2, 'elsewhere', $3, $3, $4, $5, $6, app_staff(), app_device())
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, body.amountPence, body.reference, body.via, approver]);
      if (!ins.rows[0]) {
        const prior = (await c.query(`select tender, amount_pence from payment where order_id = $1 and idempotency_key = $2`, [id, body.idempotencyKey])).rows[0];
        if (prior?.tender !== 'elsewhere' || prior?.amount_pence !== body.amountPence) throw new HttpError(409, 'key_reused', 'That request key was already used for a different payment');
      }
      return loadOrder(c, id);
    });
  });

  // A card taken on the card machine by itself (Dojo standalone mode), because the till could
  // not reach Dojo. A manager records it with the machine's receipt reference and the card's
  // last 4 digits; Home Office matches it against Dojo's own list later (031_manual_card.sql).
  app.post('/v1/orders/:id/payments/manual-card', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const body = z.object({
      idempotencyKey: Uuid,
      amountPence: z.number().int().min(1).max(10_000_000),
      reference: z.string().trim().toUpperCase().regex(/^[A-Z0-9/-]{4,30}$/, 'Type the reference from the card machine receipt'),
      last4: z.string().regex(/^\d{4}$/, 'Type the last 4 digits of the card'),
      managerPin: Pin.optional(),
    }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const manager = await managerFor(c, req, body.managerPin);
      const ins = await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, card_ref, card_last4, approved_by, taken_by, taken_device)
         values ($1, app_site(), $2, 'card_manual', $3, $3, $4, $5, $6, app_staff(), app_device())
         on conflict (order_id, idempotency_key) do nothing returning id`,
        [id, body.idempotencyKey, body.amountPence, body.reference, body.last4, manager]).catch((e: { code?: string; constraint?: string }) => {
          if (e.code === '23505' && e.constraint === 'payment_manual_card_once') {
            throw new HttpError(409, 'already_recorded', 'That card machine receipt is already recorded on a bill');
          }
          throw e;
        });
      if (!ins.rows[0]) {
        const prior = (await c.query(`select tender, amount_pence from payment where order_id = $1 and idempotency_key = $2`, [id, body.idempotencyKey])).rows[0];
        if (prior?.tender !== 'card_manual' || prior?.amount_pence !== body.amountPence) throw new HttpError(409, 'key_reused', 'That request key was already used for a different payment');
      }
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

  /** The till's own receipt printer, or the site's first one. */
  async function receiptPrinter(c: pg.PoolClient) {
    const { rows } = await c.query<{ id: string; language: 'escpos' | 'escpos-impact'; columns: number }>(
      `select p.id, p.language, p.columns from printer p
         left join device d on d.id = app_device()
        where p.active and p.station = 'receipt' and p.site_id = app_site()
        order by (p.id = d.receipt_printer_id) desc, p.name limit 1`);
    if (!rows[0]) throw new HttpError(409, 'no_printer', 'No receipt printer is set up for this till');
    return rows[0];
  }

  async function siteDetails(c: pg.PoolClient) {
    return (await c.query(`select name, legal_name, address, phone, vat_number, receipt_footer, logo_bitmap, logo_width, logo_height
                             from site where id = app_site()`)).rows[0];
  }

  /** One receipt line per discount; bill discounts share out what is left after item discounts. */
  function discountLines(order: Record<string, unknown>) {
    const ds = (order.discounts ?? []) as { name: string; line_id: string | null; line_discount_pence: number | null; kind: string; percent_bp: number | null; amount_pence: number | null }[];
    const total = order.discount_pence as number;
    const items = ds.filter((d) => d.line_id).map((d) => ({ name: d.name, pence: d.line_discount_pence ?? 0 }));
    const billPart = total - items.reduce((s, x) => s + x.pence, 0);
    const bill = ds.filter((d) => !d.line_id);
    if (bill.length) items.push({ name: bill.map((d) => d.kind === 'percent' ? `${d.name.replace(/\s*\d+%$/, '')} ${(d.percent_bp ?? 0) / 100}%` : d.name).join(', '), pence: billPart });
    return items.filter((x) => x.pence > 0);
  }

  /** Everything on a bill or receipt, for printing or emailing. */
  async function receiptData(c: pg.PoolClient, id: string): Promise<Omit<ReceiptData, 'language' | 'columns'>> {
    const order = await loadOrder(c, id) as Record<string, unknown> & { lines: Record<string, unknown>[]; payments: Record<string, unknown>[] };
    const vat = (await c.query<{ id: string; vat_code: string; vat_rate_bp: number }>(
      `select id, vat_code, vat_rate_bp from order_line where order_id = $1`, [id])).rows;
    const codeOf = new Map(vat.map((v) => [v.id, v]));
    const label = order.table_label as string | null;
    return {
      site: await siteDetails(c), server: (order.server_name as string | null) ?? '', at: new Date(), final: order.status === 'closed',
      training: order.training as boolean,
      table: order.order_type === 'room' ? `Room ${label}` : label ? (/^\d+$/.test(label) ? `Table ${label}` : label) : order.order_type === 'bar' ? 'Bar' : 'Takeaway',
      orderRef: `Bill ${order.bill_ref as string}`,
      lines: order.lines.filter((l) => l.status === 'active').map((l) => {
        // Options that cost extra are shown on the receipt; free ones (cooking, no ice) are not.
        const paid = ((l.modifiers ?? []) as { name: string; price: number }[]).filter((m) => m.price > 0).map((m) => m.name);
        const base = l.weight_g ? `${l.name} ${((l.weight_g as number) / 1000).toFixed(3)}kg @ £${((l.price_per_kg_pence as number) / 100).toFixed(2)}/kg` : l.name as string;
        return {
          qty: l.qty as number, name: paid.length ? `${base} (+ ${paid.join(', ')})` : base,
          total_pence: l.line_total_pence as number, net_pence: l.net_pence as number,
          vat_code: codeOf.get(l.id as string)!.vat_code, vat_rate_bp: codeOf.get(l.id as string)!.vat_rate_bp };
      }),
      discounts: discountLines(order),
      itemsPence: order.items_pence as number, servicePence: order.service_pence as number, serviceBp: order.service_charge_bp as number,
      totalPence: order.due_pence as number,
      payments: order.payments.map((p) => ({ tender: p.tender as string, amount_pence: p.amount_pence as number, change_pence: p.change_pence as number })),
      roomCharges: ((order.room_charges ?? []) as { bill_ref: string; from_label: string; from_type: string; amount_pence: number }[])
        .map((x) => ({ label: `${x.from_type === 'table' && /^\d+$/.test(x.from_label) ? `Table ${x.from_label}` : x.from_label} ${x.bill_ref}`, pence: x.amount_pence })),
      chargedToRoom: (order.charged_to_room as string | null) ?? null,
    };
  }

  // Prints the bill (open) or the VAT receipt (closed) on the till's receipt printer.
  app.post('/v1/orders/:id/receipt', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    return withTx(pool, ctxOf(req), async (c) => {
      const data = await receiptData(c, id);
      const printer = await receiptPrinter(c);
      const body = receiptTicket({ ...data, language: printer.language, columns: printer.columns });
      await c.query(`insert into print_job (site_id, printer_id, kind, order_id, body) values (app_site(), $1, 'receipt', $2, $3)`, [printer.id, id, body]);
      return { printed: true };
    });
  });

  // X read: the figures so far. Supervisors and above.
  app.get('/v1/reports/x', async (req) => withTx(pool, ctxOf(req), async (c) =>
    (await c.query('select x_read() as t')).rows[0].t));

  async function printRead(c: pg.PoolClient, kind: 'X' | 'Z', totals: Record<string, unknown>, extra: { number?: number; cash?: { expected: number; counted: number; variance: number; reason: string | null; floatLeft?: number; toBank?: number } }, by: string) {
    const printer = await receiptPrinter(c);
    const site = await siteDetails(c);
    const body = readTicket({ site: site.name, kind, by, at: new Date(), totals: totals as never, language: printer.language, columns: printer.columns, ...extra });
    await c.query(`insert into print_job (site_id, printer_id, kind, body) values (app_site(), $1, 'report', $2)`, [printer.id, body]);
  }

  app.post('/v1/reports/x/print', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const t = (await c.query('select x_read() as t')).rows[0].t;
    await printRead(c, 'X', t, {}, req.staff!.name);
    return { printed: true };
  }));

  // Z read: closes the day. Managers only, every bill closed, cash counted.
  app.post('/v1/reports/z', async (req) => {
    const b = z.object({ countedPence: z.number().int().min(0).max(100_000_000), reason: z.string().trim().max(200).optional() }).strict().parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const id = (await c.query<{ id: string }>('select make_z_report($1, $2) as id', [b.countedPence, b.reason ?? null])).rows[0]!.id;
      const zr = (await c.query(`select * from z_report where id = $1`, [id])).rows[0];
      let printed = true;
      try {
        await c.query('savepoint print');
        await printRead(c, 'Z', zr.totals, { number: zr.number, cash: { expected: zr.cash_expected, counted: zr.cash_counted, variance: zr.variance, reason: zr.variance_reason, floatLeft: zr.float_left, toBank: zr.to_bank } }, req.staff!.name);
      } catch {
        await c.query('rollback to savepoint print');
        printed = false; // no receipt printer: the Z read still stands
      }
      return { ...zr, printed };
    });
  });

  app.get('/v1/reports/z', async (req) => withTx(pool, ctxOf(req), async (c) => ({
    reports: (await c.query(`select id, number, from_at, to_at, (totals->>'total_pence')::int as total_pence, cash_expected, cash_counted, variance
                               from z_report order by number desc limit 10`)).rows,
  })));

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
