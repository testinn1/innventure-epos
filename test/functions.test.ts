// Till functions: options and notes, allergies, seats and split bills, moving items, joining
// tables, handing over, reopening, sold out, alcohol checks, takeaway VAT, training mode and
// email receipts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Mailer } from '../src/lib/mailer.js';
import { cfg, device, fakeDojo, key, owner, pool, screen, signIn, staff, till } from './helpers.js';

const SITE = 'WELLY';
const COKE = 221413;
const FISH = 237713;
const STEAK = 910001;
const SARNIE = 910002;
const BEER = 910003;
let cooking: { id: number; options: number[] };
let sauce: { id: number; options: number[] };
let siteId: number;

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

async function product(plu: number, name: string, pence: number, course: string, extra = '') {
  const p = (await owner.query(`insert into product (plu, name, vat_code_id, default_course, master_price_pence, station) values ($1, $2, 1, $3, $4, $5) returning id`,
    [plu, name, course, pence, course === 'drinks' ? 'bar' : 'kitchen'])).rows[0].id;
  await owner.query(`insert into site_product (site_id, product_id) select id, $1 from site`, [p]);
  if (extra) await owner.query(`update product set ${extra} where id = $1`, [p]);
  return p;
}

beforeAll(async () => {
  siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
  const steak = await product(STEAK, 'Ribeye Steak', 2400, 'large');
  await product(SARNIE, 'Cold Sandwich', 650, 'small', `takeaway_vat_code_id = 2`);
  await product(BEER, 'Pint of Ale', 550, 'drinks', `alcohol = true`);
  const g1 = (await owner.query(`insert into modifier_group (name, min_choices, max_choices) values ('Cooking', 1, 1) returning id`)).rows[0].id;
  const g2 = (await owner.query(`insert into modifier_group (name, min_choices, max_choices) values ('Sauce', 0, 2) returning id`)).rows[0].id;
  const o1 = [];
  for (const n of ['Rare', 'Medium', 'Well done']) o1.push((await owner.query(`insert into modifier_option (group_id, name) values ($1, $2) returning id`, [g1, n])).rows[0].id);
  const o2 = [];
  for (const n of ['Peppercorn', 'Bearnaise']) o2.push((await owner.query(`insert into modifier_option (group_id, name, price_pence) values ($1, $2, 250) returning id`, [g2, n])).rows[0].id);
  await owner.query(`insert into product_modifier_group (product_id, group_id, sort) values ($1, $2, 0), ($1, $3, 1)`, [steak, g1, g2]);
  cooking = { id: g1, options: o1 };
  sauce = { id: g2, options: o2 };
  await owner.query(`insert into product_allergen (plu, contains, may_contain) values ($1, '{Milk,Mustard}', '{}')`, [STEAK]);
});

const add = (t: Awaited<ReturnType<typeof till>>, order: string, plu: number, extra: object = {}) =>
  t.call('POST', `/v1/orders/${order}/lines`, { idempotencyKey: key(), plu, qty: 1, ...extra });
const open = async (t: Awaited<ReturnType<typeof till>>, body: object = { orderType: 'bar' }) =>
  (await t.call('POST', '/v1/orders', body)).json();

describe('options (modifiers) and quick notes', () => {
  it('needs the required choice, allows only linked options, and adds their prices', async () => {
    const t = await till(SITE);
    const o = await open(t);
    const none = await add(t, o.id, STEAK);
    expect(none.statusCode).toBe(409);
    expect(none.json().message).toMatch(/choose the options/i);
    expect((await add(t, o.id, STEAK, { modifierIds: [cooking.options[0], cooking.options[1]] })).json().message).toMatch(/too many/i);
    expect((await add(t, o.id, COKE, { modifierIds: [sauce.options[0]] })).json().message).toMatch(/not available/i);
    expect((await add(t, o.id, STEAK, { modifierIds: [sauce.options[0]] })).json().message).toMatch(/choose cooking/i);
    const ok = (await add(t, o.id, STEAK, { modifierIds: [cooking.options[1], sauce.options[0]] })).json();
    const line = ok.lines[0];
    expect(line.unit_price_pence).toBe(2650);
    expect(line.modifiers.map((m: { name: string }) => m.name)).toEqual(['Medium', 'Peppercorn']);
    const j = await owner.query(`select data from journal where event = 'line.add' and data->>'line' = $1`, [line.id]);
    expect(j.rows[0].data.options).toHaveLength(2);
  });

  it('a till cannot change the price of an option or sneak options in after', async () => {
    const t = await till(SITE);
    const { withTx } = await import('../src/db/pool.js');
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, (c) =>
      c.query(`update modifier_option set price_pence = 0`))).rejects.toMatchObject({ code: '42501' });
    const o = await open(t);
    const l = (await add(t, o.id, STEAK, { modifierIds: [cooking.options[0]] })).json().lines[0];
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, (c) =>
      c.query(`update order_line set modifier_ids = $2 where id = $1`, [l.id, [cooking.options[0], sauce.options[0]]]))).rejects.toMatchObject({ code: '42501' });
  });

  it('sends options, notes and quick notes to the menu and the kitchen', async () => {
    const t = await till(SITE);
    const menu = (await t.call('GET', '/v1/menu')).json();
    expect(menu.items.find((i: { plu: number }) => i.plu === STEAK).modifier_groups).toEqual([cooking.id, sauce.id]);
    expect(menu.modifierGroups.find((g: { id: number }) => g.id === cooking.id).options).toHaveLength(3);
    expect(menu.notes.some((n: { applies_to: string; text: string }) => n.applies_to === 'drinks' && n.text === 'No ice')).toBe(true);

    const o = await open(t, { orderType: 'table', tableLabel: '40' });
    await add(t, o.id, STEAK, { modifierIds: [cooking.options[2], sauce.options[1]] });
    await t.call('POST', `/v1/orders/${o.id}/allergies`, { allergies: ['Milk'] });
    await t.call('POST', `/v1/orders/${o.id}/send`);
    const k = await screen(SITE);
    const feed = (await k.call('GET', '/v1/kitchen')).json();
    const ticket = feed.tickets.find((x: { orderId: string }) => x.orderId === o.id);
    expect(ticket.allergies).toEqual(['Milk']);
    const item = ticket.courses[0].items[0];
    expect(item.mods).toEqual(['Well done', 'Bearnaise']);
    expect(item.allergens).toEqual(['Milk']);
  });
});

describe('allergies on a bill', () => {
  it('are kept on the bill and journaled', async () => {
    const t = await till(SITE);
    const o = await open(t);
    const r = (await t.call('POST', `/v1/orders/${o.id}/allergies`, { allergies: ['Peanuts', 'Milk', 'Milk'] })).json();
    expect(r.allergies).toEqual(['Milk', 'Peanuts']);
    expect((await t.call('POST', `/v1/orders/${o.id}/allergies`, { allergies: ['<script>'] })).statusCode).toBe(400);
    const j = await owner.query(`select data from journal where event = 'order.allergies' and data->>'order' = $1`, [o.id]);
    expect(j.rows[0].data.allergies).toEqual(['Milk', 'Peanuts']);
  });
});

describe('seats and split bills', () => {
  it('puts items on seats and marks items paid for by one guest', async () => {
    const t = await till(SITE);
    const o = await open(t, { orderType: 'table', tableLabel: '41' });
    await add(t, o.id, COKE);
    const two = (await add(t, o.id, FISH)).json();
    const [a, b] = two.lines;
    const seated = (await t.call('POST', `/v1/orders/${o.id}/lines/${a.id}`, { seat: 2 })).json();
    expect(seated.lines.find((l: { id: string }) => l.id === a.id).seat).toBe(2);
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 435 });
    const marked = (await t.call('POST', `/v1/orders/${o.id}/lines/split-paid`, { lineIds: [a.id] })).json();
    expect(marked.lines.find((l: { id: string }) => l.id === a.id).split_paid_at).not.toBeNull();
    expect(marked.lines.find((l: { id: string }) => l.id === b.id).split_paid_at).toBeNull();
  });
});

describe('moving items and joining tables', () => {
  it('moves items to another table, opening a bill there, and journals it', async () => {
    const t = await till(SITE);
    const a = await open(t, { orderType: 'table', tableLabel: '50' });
    await add(t, a.id, COKE);
    const l = (await add(t, a.id, FISH)).json().lines;
    const fish = l.find((x: { plu: number }) => x.plu === FISH);
    const r = (await t.call('POST', `/v1/orders/${a.id}/lines/move`, { lineIds: [fish.id], toTable: '51' })).json();
    expect(r.from.lines.filter((x: { status: string }) => x.status === 'active')).toHaveLength(1);
    expect(r.to.table_label).toBe('51');
    expect(r.to.lines[0].id).toBe(fish.id);
    expect(r.to.lines[0].sent_at).toBeNull();
    const j = await owner.query(`select data from journal where event = 'order.lines_moved' and data->>'from' = $1`, [a.id]);
    expect(j.rows[0].data.to_table).toBe('51');
  });

  it('will not move items someone has paid for, items with a discount, or items on a closed bill', async () => {
    const t = await till(SITE, 'supervisor');
    const a = await open(t, { orderType: 'table', tableLabel: '52' });
    const lines = (await add(t, a.id, COKE)).json().lines;
    await t.call('POST', `/v1/orders/${a.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 400 });
    const paid = await t.call('POST', `/v1/orders/${a.id}/lines/move`, { lineIds: [lines[0].id], toTable: '53' });
    expect(paid.statusCode).toBe(409);
    expect(paid.json().message).toMatch(/refund first/i);

    const b = await open(t, { orderType: 'table', tableLabel: '54' });
    const bl = (await add(t, b.id, FISH)).json().lines;
    const rule = (await owner.query(`select id from discount_rule where code = 'COMP'`)).rows[0].id;
    await t.call('POST', `/v1/orders/${b.id}/discounts`, { ruleId: rule, lineId: bl[0].id, note: 'Cold' });
    const disc = await t.call('POST', `/v1/orders/${b.id}/lines/move`, { lineIds: [bl[0].id], toTable: '55' });
    expect(disc.json().message).toMatch(/discount/i);

    // Lines from another bill can't be passed in through this bill.
    const c = await open(t, { orderType: 'table', tableLabel: '56' });
    const other = await t.call('POST', `/v1/orders/${c.id}/lines/move`, { lineIds: [bl[0].id], toTable: '57' });
    expect(other.statusCode).toBe(409);
  });

  it('a till cannot move a line by changing it directly', async () => {
    const t = await till(SITE);
    const a = await open(t);
    const b = await open(t);
    const l = (await add(t, a.id, COKE)).json().lines[0];
    const { withTx } = await import('../src/db/pool.js');
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, (c) =>
      c.query(`update order_line set order_id = $2 where id = $1`, [l.id, b.id]))).rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, async (c) => {
      await c.query(`select set_config('app.move_lines', '1', true)`);
      await c.query(`update order_line set order_id = $2 where id = $1`, [l.id, b.id]);
    })).rejects.toMatchObject({ code: '42501' });
  });

  it('joins two tables: items and guests move and the empty bill closes', async () => {
    const t = await till(SITE);
    const a = await open(t, { orderType: 'table', tableLabel: '60', covers: 2 });
    const b = await open(t, { orderType: 'table', tableLabel: '61', covers: 3 });
    await add(t, a.id, COKE);
    await add(t, b.id, FISH);
    await t.call('POST', `/v1/orders/${b.id}/allergies`, { allergies: ['Gluten'] });
    const merged = (await t.call('POST', `/v1/orders/${b.id}/merge`, { intoOrderId: a.id })).json();
    expect(merged.lines.filter((l: { status: string }) => l.status === 'active')).toHaveLength(2);
    expect(merged.covers).toBe(5);
    expect(merged.allergies).toEqual(['Gluten']);
    expect((await t.call('GET', `/v1/orders/${b.id}`)).json().status).toBe('closed');

    const c = await open(t, { orderType: 'table', tableLabel: '62' });
    await add(t, c.id, COKE);
    await t.call('POST', `/v1/orders/${c.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 100 });
    expect((await t.call('POST', `/v1/orders/${c.id}/merge`, { intoOrderId: a.id })).json().message).toMatch(/payments/i);
  });
});

describe('handing a bill over', () => {
  it('only to someone working at this site', async () => {
    const t = await till(SITE);
    const here = await staff(SITE, 'team', 'Jo Here');
    const away = await staff('BWAY', 'team', 'Not Here');
    const o = await open(t);
    expect((await t.call('GET', '/v1/staff/here')).json().staff.some((s: { name: string }) => s.name === 'Jo Here')).toBe(true);
    const r = (await t.call('POST', `/v1/orders/${o.id}/transfer`, { staffId: here.id })).json();
    expect(r.server_name).toBe('Jo Here');
    expect((await t.call('POST', `/v1/orders/${o.id}/transfer`, { staffId: away.id })).statusCode).toBe(409);
    const j = await owner.query(`select data from journal where event = 'order.transferred' and data->>'order' = $1`, [o.id]);
    expect(Number(j.rows[0].data.to)).toBe(here.id);
  });
});

describe('reopening a closed bill', () => {
  it('needs a manager and a reason, and is journaled', async () => {
    const team = await till(SITE);
    const sup = await till(SITE, 'supervisor');
    const mgr = await staff(SITE, 'manager');
    const o = await open(sup);
    await add(sup, o.id, COKE);
    await sup.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 395 });
    await sup.call('POST', `/v1/orders/${o.id}/close`);
    expect((await team.call('POST', `/v1/orders/${o.id}/reopen`, { reason: 'Forgot the crisps' })).statusCode).toBe(403);
    expect((await sup.call('POST', `/v1/orders/${o.id}/reopen`, { reason: 'Forgot the crisps' })).statusCode).toBe(403);
    const r = await sup.call('POST', `/v1/orders/${o.id}/reopen`, { reason: 'Forgot the crisps', managerPin: mgr.pin });
    expect(r.json().status).toBe('open');
    const j = await owner.query(`select data, approver_staff_id from journal where event = 'order.reopened' and data->>'order' = $1`, [o.id]);
    expect(Number(j.rows[0].approver_staff_id)).toBe(mgr.id);
    // Add the forgotten item, pay and close again: it goes to IndiCater once, after it closes.
    await add(sup, o.id, COKE);
    await sup.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 395 });
    expect((await sup.call('POST', `/v1/orders/${o.id}/close`)).json().status).toBe('closed');
    expect((await owner.query(`select status from indicater_outbox where order_id = $1`, [o.id])).rows[0].status).toBe('pending');
  });

  it('not once it has a refund or is on a Z read (a bill sent to IndiCater is corrected there instead)', async () => {
    const m = await till('FOREST', 'manager');
    const bill = async () => {
      const o = await open(m);
      await add(m, o.id, COKE);
      await m.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 395 });
      await m.call('POST', `/v1/orders/${o.id}/close`);
      return (await m.call('GET', `/v1/orders/${o.id}`)).json();
    };
    const refunded = await bill();
    await m.call('POST', `/v1/orders/${refunded.id}/refunds`, { idempotencyKey: key(), paymentId: refunded.payments[0].id, amountPence: 100, reason: 'Flat' });
    expect((await m.call('POST', `/v1/orders/${refunded.id}/reopen`, { reason: 'Test' })).json().message).toMatch(/refund/i);

    const sent = await bill();
    await owner.query(`update indicater_outbox set status = 'sent', sent_at = now() where order_id = $1`, [sent.id]);
    await owner.query(`update indicater_outbox set cash_sale_id = 999 where order_id = $1`, [sent.id]);
    expect((await m.call('POST', `/v1/orders/${sent.id}/reopen`, { reason: 'Test' })).json().status).toBe('open');
    expect((await owner.query(`select status from indicater_outbox where order_id = $1`, [sent.id])).rows[0].status).toBe('held');
    await m.call('POST', `/v1/orders/${sent.id}/close`);

    const zed = await bill();
    const x = (await m.call('GET', '/v1/reports/x')).json();
    const z = await m.call('POST', '/v1/reports/z', { countedPence: x.cash_pence });
    expect(z.statusCode).toBe(200);
    expect((await m.call('POST', `/v1/orders/${zed.id}/reopen`, { reason: 'Test' })).json().message).toMatch(/Z read/);
  });

  it('a till cannot reopen a bill directly', async () => {
    const t = await till(SITE, 'manager');
    const o = await open(t);
    await t.call('POST', `/v1/orders/${o.id}/close`);
    const { withTx } = await import('../src/db/pool.js');
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, async (c) => {
      await c.query(`select set_config('app.reopen', $1, true)`, [o.id]);
      await c.query(`update guest_order set status = 'open' where id = $1`, [o.id]);
    })).rejects.toMatchObject({ code: '42501' });
  });
});

describe('sold out and counts', () => {
  it('stops sales when sold out, counts down, gives back voids, and comes back on', async () => {
    const t = await till(SITE, 'supervisor');
    const o = await open(t);
    expect((await t.call('POST', '/v1/items/limits', { plu: FISH, action: 'sold_out' })).statusCode).toBe(200);
    const no = await add(t, o.id, FISH);
    expect(no.json().message).toMatch(/sold out/i);
    expect((await t.call('GET', '/v1/menu')).json().limits.find((l: { plu: number }) => l.plu === FISH).remaining).toBeNull();

    await t.call('POST', '/v1/items/limits', { plu: FISH, action: 'count', remaining: 2 });
    expect((await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 3 })).json().message).toMatch(/only 2/i);
    const one = (await add(t, o.id, FISH)).json();
    await add(t, o.id, FISH);
    expect((await add(t, o.id, FISH)).json().message).toMatch(/sold out/i);
    await t.call('POST', `/v1/orders/${o.id}/lines/${one.lines[0].id}/void`, { reason: 'Changed mind' });
    expect((await t.call('GET', '/v1/items/limits')).json().limits.find((l: { plu: number }) => l.plu === FISH).remaining).toBe(1);

    await t.call('POST', '/v1/items/limits', { plu: FISH, action: 'back_on' });
    expect((await add(t, o.id, FISH)).statusCode).toBe(200);
    const j = await owner.query(`select event from journal where event like 'item.%' and site_id = $1 order by seq`, [siteId]);
    expect(j.rows.map((r) => r.event)).toEqual(['item.sold_out', 'item.count', 'item.back_on']);
  });

  it('a limit for today only lapses at the next trading day; keep-off stays', async () => {
    const t = await till(SITE);
    await t.call('POST', '/v1/items/limits', { plu: COKE, action: 'sold_out' });
    await owner.query(`update item_limit set until_date = trading_date() - 1 where product_id = (select id from product where plu = $1)`, [COKE]);
    const o = await open(t);
    expect((await add(t, o.id, COKE)).statusCode).toBe(200);
    await t.call('POST', '/v1/items/limits', { plu: COKE, action: 'sold_out', keepOff: true });
    expect((await owner.query(`select until_date from item_limit where product_id = (select id from product where plu = $1)`, [COKE])).rows[0].until_date).toBeNull();
    await t.call('POST', '/v1/items/limits', { plu: COKE, action: 'back_on' });
  });
});

describe('alcohol', () => {
  it('blocks alcohol outside licensed hours unless a manager allows it for the bill', async () => {
    // Hours that start an hour from now and end an hour later (or ended earlier today, late at night).
    const now = (await owner.query(`select extract(hour from now() at time zone 'Europe/London')::int as h`)).rows[0].h;
    const [opens, closes] = now < 21 ? [`${String(now + 1).padStart(2, '0')}:00`, `${String(now + 2).padStart(2, '0')}:00`] : ['10:00', '11:00'];
    for (let d = 0; d < 7; d++) await owner.query(`insert into site_licence_hours (site_id, dow, opens, closes) values ($1, $2, $3, $4)`, [siteId, d, opens, closes]);
    try {
      const t = await till(SITE);
      const mgr = await staff(SITE, 'manager');
      const o = await open(t);
      expect((await add(t, o.id, BEER)).json().message).toMatch(/licensed hours/);
      expect((await add(t, o.id, COKE)).statusCode).toBe(200);
      expect((await t.call('GET', '/v1/menu')).json().alcoholAllowedNow).toBe(false);
      expect((await t.call('POST', `/v1/orders/${o.id}/licence-override`, { reason: 'Private party' })).statusCode).toBe(403);
      const ok = await t.call('POST', `/v1/orders/${o.id}/licence-override`, { reason: 'Private party', managerPin: mgr.pin });
      expect(Number(ok.json().licence_override_by)).toBe(mgr.id);
      expect((await add(t, o.id, BEER)).statusCode).toBe(200);
      const j = await owner.query(`select approver_staff_id from journal where event = 'alcohol.licence_override' and data->>'order' = $1`, [o.id]);
      expect(Number(j.rows[0].approver_staff_id)).toBe(mgr.id);
    } finally {
      await owner.query(`delete from site_licence_hours where site_id = $1`, [siteId]);
    }
  });

  it('records Challenge 25 checks and refusals', async () => {
    const t = await till(SITE, 'supervisor');
    const o = await open(t);
    const r = (await t.call('POST', `/v1/orders/${o.id}/age-checked`)).json();
    expect(Number(r.age_checked_by)).toBe(t.person.id);
    expect((await t.call('POST', '/v1/refusals', { reason: 'no_id', note: 'Said he was 19' })).statusCode).toBe(200);
    expect((await t.call('POST', '/v1/refusals', { reason: 'cheeky' })).statusCode).toBe(400);
    expect((await t.call('GET', '/v1/refusals')).json().refusals[0]).toMatchObject({ reason: 'no_id', note: 'Said he was 19' });
    const x = (await t.call('GET', '/v1/reports/x')).json();
    expect(x.refusals).toBeGreaterThanOrEqual(1);
  });
});

describe('takeaway VAT', () => {
  it('uses the takeaway VAT code on takeaway bills only', async () => {
    const t = await till(SITE);
    const away = await open(t, { orderType: 'takeaway' });
    expect((await add(t, away.id, SARNIE)).json().lines[0].vat_rate_bp).toBe(0);
    const inside = await open(t);
    expect((await add(t, inside.id, SARNIE)).json().lines[0].vat_rate_bp).toBe(2000);
  });
});

describe('service charge PIN choice', () => {
  it('lets team members remove service charge without a PIN where the site allows', async () => {
    const t = await till('JOLLY');
    const o = await open(t, { orderType: 'table', tableLabel: '9' });
    await add(t, o.id, FISH);
    expect((await t.call('POST', `/v1/orders/${o.id}/service-charge/remove`, { reason: 'Slow service' })).statusCode).toBe(403);
    await owner.query(`update site set service_removal_pin = false where code = 'JOLLY'`);
    try {
      const r = (await t.call('POST', `/v1/orders/${o.id}/service-charge/remove`, { reason: 'Slow service' })).json();
      expect(r.service_charge_bp).toBe(0);
    } finally {
      await owner.query(`update site set service_removal_pin = true where code = 'JOLLY'`);
    }
  });
});

describe('training mode', () => {
  it('practice bills take cash only and stay out of the figures and IndiCater', async () => {
    const m = await till('XKEYS', 'manager');
    const before = (await m.call('GET', '/v1/reports/x')).json();
    const dev = await device('XKEYS');
    await owner.query(`update device set training = true where id = $1`, [dev.id]);
    const p = await staff('XKEYS', 'manager');
    const session = await signIn(dev, p.pin);
    const { getApp } = await import('./helpers.js');
    const app = await getApp();
    const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, ...(payload ? { payload } : {}), headers: { 'x-device-token': dev.token, authorization: `Bearer ${session}` } });
    expect((await call('GET', '/v1/me')).json().training).toBe(true);
    const o = (await call('POST', '/v1/orders', { orderType: 'bar' })).json();
    expect(o.training).toBe(true);
    await call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    expect((await call('POST', `/v1/orders/${o.id}/card`, { amountPence: 395 })).statusCode).toBeGreaterThanOrEqual(400);
    await call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 395 });
    const closed = (await call('POST', `/v1/orders/${o.id}/close`)).json();
    expect(closed.status).toBe('closed');
    expect((await call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: closed.payments[0].id, amountPence: 100, reason: 'Test' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await call('POST', '/v1/cash/movements', { idempotencyKey: key(), kind: 'paid_out', amountPence: 100, reason: 'Milk' })).statusCode).toBeGreaterThanOrEqual(400);
    const after = (await m.call('GET', '/v1/reports/x')).json();
    expect(after.bills).toBe(before.bills);
    expect(after.total_pence).toBe(before.total_pence);
    expect((await owner.query(`select 1 from indicater_outbox where order_id = $1`, [o.id])).rowCount).toBe(0);
    expect((await call('POST', '/v1/reports/z', { countedPence: 0 })).json().message).toMatch(/training/);
  });
});

describe('email receipts', () => {
  it('sends the receipt and keeps only a masked address', async () => {
    const sent: { to: string; subject: string; text: string; html: string }[] = [];
    const mailer: Mailer = { send: async (to, subject, text, html) => { sent.push({ to, subject, text, html }); } };
    const app = await buildApp(cfg, pool, { dojo: fakeDojo.dojo, mailer });
    const t = await till(SITE);
    const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, ...(payload ? { payload } : {}), headers: { 'x-device-token': t.dev.token, authorization: `Bearer ${t.session}` } });
    const o = (await call('POST', '/v1/orders', { orderType: 'bar' })).json();
    await call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    expect((await call('POST', `/v1/orders/${o.id}/email`, { email: 'guest@example.com' })).json().message).toMatch(/once the bill is paid/);
    await call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 395 });
    await call('POST', `/v1/orders/${o.id}/close`);
    expect((await call('POST', `/v1/orders/${o.id}/email`, { email: 'guest@example.com\r\nBcc: x@y.z' })).statusCode).toBe(400);
    const r = await call('POST', `/v1/orders/${o.id}/email`, { email: 'Guest@Example.com' });
    expect(r.json()).toEqual({ sent: true });
    expect(sent[0]!.to).toBe('guest@example.com');
    expect(sent[0]!.text).toContain('Icon Coca Cola');
    expect(sent[0]!.html).toContain('Total paid');
    const row = (await owner.query(`select to_masked, status from email_receipt where order_id = $1`, [o.id])).rows[0];
    expect(row).toEqual({ to_masked: 'g***@example.com', status: 'sent' });
    await app.close();
  });

  it('says so when email is not set up', async () => {
    const t = await till(SITE);
    const o = await open(t);
    expect((await t.call('POST', `/v1/orders/${o.id}/email`, { email: 'a@b.co' })).statusCode).toBe(503);
  });
});
