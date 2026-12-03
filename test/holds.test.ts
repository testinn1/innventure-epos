// Hotel stays: a card hold at check-in, taken from at check-out, raised when the bill is more.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdExpiry } from '../src/routes/holds.js';
import { withTx } from '../src/db/pool.js';
import { fakeDojo, key, linkCardMachine, owner, pool, staff, till } from './helpers.js';

const SITE = 'BWAY';
const ROOM = 991013;
const COKE = 221413;
type Till = Awaited<ReturnType<typeof till>>;
let siteId = 0;

beforeAll(async () => {
  siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
  const p = (await owner.query(
    `insert into product (plu, name, category, vat_code_id, default_course, station, master_price_pence, service_charge_exempt, open_price, open_price_max_pence, accommodation)
     values ($1, 'Room night', 'Accommodation', 1, 'none', 'none', 0, true, true, 100000, true) returning id`, [ROOM])).rows[0].id;
  await owner.query(`insert into site_product (site_id, product_id, available) values ($1, $2, true)`, [siteId, p]);
});
afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

async function reception(role = 'team') {
  const t = await till(SITE, role);
  await linkCardMachine(t.dev.id);
  return t;
}
const room = () => `R${Math.floor(Math.random() * 90000) + 10000}`;
async function checkIn(t: Till, holdPence = 20000, nights = 2) {
  fakeDojo.next = 'Captured';
  const r = (await t.call('POST', '/v1/rooms/check-in', { room: room(), guest: 'Mary Smith', bookingRef: 'BK-1001', nights, holdPence })).json();
  const held = (await t.call('GET', `/v1/holds/${r.hold.id}`)).json(); // the guest's card goes on the machine
  return { order: held.order, hold: held.hold };
}

describe('card holds', () => {
  it('opens a room bill and holds the card, for no more than 6 days', async () => {
    const t = await reception();
    const { order, hold } = await checkIn(t, 25000, 3);
    expect(order).toMatchObject({ order_type: 'room', room_guest: 'Mary Smith', room_booking_ref: 'BK-1001', service_charge_bp: 0, paid_pence: 0 });
    expect(hold).toMatchObject({ status: 'held', held_pence: 25000 });
    const intent = [...fakeDojo.intents.values()].find((i) => i.metadata.holdId === hold.id)!;
    expect(intent).toMatchObject({ manual: true, status: 'Authorized', expireIn: '04.00:00:00' });
    expect(holdExpiry(30).expireIn).toBe('06.00:00:00');
    // Nothing was taken, so nothing is on the bill as paid, and the same room cannot be opened twice.
    expect((await t.call('POST', '/v1/rooms/check-in', { room: order.table_label, guest: 'Other', nights: 1, holdPence: 0 })).statusCode).toBe(409);
    const j = await owner.query(`select event from journal where data->>'hold' = $1 order by seq`, [hold.id]);
    expect(j.rows.map((r) => r.event)).toEqual(['hold.started', 'hold.held']);
  });

  it('takes the bill from the hold at check-out, and Dojo gives the rest back', async () => {
    const t = await reception();
    const { order } = await checkIn(t, 30000);
    // An empty room bill cannot close while the card is still held: take from it or let it go.
    expect((await t.call('POST', `/v1/orders/${order.id}/close`)).json().message).toMatch(/card hold/);
    await t.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 24000, note: 'BK-1001' });
    await t.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    const due = (await t.call('GET', `/v1/orders/${order.id}`)).json().due_pence;
    const r = (await t.call('POST', `/v1/orders/${order.id}/hold/take`)).json();
    expect(r.order.paid_pence).toBe(due);
    expect(r.order.payments[0]).toMatchObject({ tender: 'card', amount_pence: due });
    expect(r.order.hold).toMatchObject({ status: 'taken', captured_pence: due });
    const intent = fakeDojo.intents.get([...fakeDojo.intents.values()].find((i) => i.metadata.orderId === order.id)!.id)!;
    expect(intent.captures!.map((c) => c.amount)).toEqual([due]);
    expect((await t.call('POST', `/v1/orders/${order.id}/close`)).json().status).toBe('closed');
  });

  it('raises the hold when the bill is more, or takes the hold and leaves the rest when the card says no', async () => {
    const t = await reception();
    const a = (await checkIn(t, 10000)).order;
    await t.call('POST', `/v1/orders/${a.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 15000, note: 'BK-2' });
    const r = (await t.call('POST', `/v1/orders/${a.id}/hold/take`)).json();
    expect(r.notice).toBeUndefined();
    expect(r.order).toMatchObject({ paid_pence: 15000, hold: { held_pence: 15000, captured_pence: 15000 } });

    const b = (await checkIn(t, 10000)).order;
    await t.call('POST', `/v1/orders/${b.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 15000, note: 'BK-3' });
    fakeDojo.raiseFails = true;
    const s = (await t.call('POST', `/v1/orders/${b.id}/hold/take`)).json();
    fakeDojo.raiseFails = false;
    expect(s.notice).toMatch(/would not hold more/);
    expect(s.order.paid_pence).toBe(10000);
    expect(s.order.due_pence - s.order.paid_pence).toBe(5000);
  });

  it('never takes the hold twice when Dojo\'s reply is lost', async () => {
    const t = await reception();
    const { order } = await checkIn(t, 20000);
    await t.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 12000, note: 'BK-4' });
    fakeDojo.captureHangs = true;
    const first = await t.call('POST', `/v1/orders/${order.id}/hold/take`);
    expect(first.statusCode).toBe(503);
    expect((await t.call('GET', `/v1/orders/${order.id}`)).json().paid_pence).toBe(0);
    const again = (await t.call('POST', `/v1/orders/${order.id}/hold/take`)).json();
    expect(again.order.paid_pence).toBe(12000);
    const intent = [...fakeDojo.intents.values()].find((i) => i.metadata.orderId === order.id)!;
    expect(intent.captures).toHaveLength(1);
  });

  it('lets a hold go only with a manager, and the card payment rules still hold in the database', async () => {
    const t = await reception();
    const { order } = await checkIn(t, 20000);
    const mgr = await staff(SITE, 'manager');
    expect((await t.call('POST', `/v1/orders/${order.id}/hold/release`, { reason: 'Paid cash' })).statusCode).toBe(403);
    const r = (await t.call('POST', `/v1/orders/${order.id}/hold/release`, { reason: 'Guest paid cash', managerPin: mgr.pin })).json();
    expect(r.hold.status).toBe('released');
    expect([...fakeDojo.intents.values()].find((i) => i.metadata.orderId === order.id)!.status).toBe('Reversed');

    // A made-up capture id is refused, and a capture cannot be more than is owed.
    await t.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    const ctx = { siteId, staffId: t.person.id, deviceId: t.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(
      `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
       values ($1, app_site(), gen_random_uuid(), 'card', 100, 100, 'cp_madeup', app_staff(), app_device())`, [order.id]))).rejects.toThrow(/confirmed by Dojo/);
    const other = (await checkIn(t, 5000)).order;
    const hold = (await owner.query(`select id from card_hold where order_id = $1`, [other.id])).rows[0].id;
    await expect(withTx(pool, ctx, (c) => c.query(
      `insert into card_hold_capture (hold_id, order_id, site_id, amount_pence, staff_id) values ($1, $2, app_site(), 100, app_staff())`, [hold, other.id]))).rejects.toThrow(/more than is owed/);
  });

  it('refunds a payment taken from a hold back through its Dojo hold', async () => {
    const t = await reception('manager');
    const { order } = await checkIn(t, 20000);
    await t.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 9000, note: 'BK-5' });
    const paid = (await t.call('POST', `/v1/orders/${order.id}/hold/take`)).json().order;
    await t.call('POST', `/v1/orders/${order.id}/close`);
    const before = fakeDojo.refunds.length;
    const r = (await t.call('POST', `/v1/orders/${order.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0].id, amountPence: 2000, reason: 'Late check-out waived' })).json();
    expect(r.notice).toBeUndefined();
    expect(fakeDojo.refunds.slice(before)[0]!.intentId).toBe([...fakeDojo.intents.values()].find((i) => i.metadata.orderId === order.id)!.id);
  });
});
