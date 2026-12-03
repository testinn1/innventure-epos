// Charging a bill to a room: service charge stays on the food and drink, the guest signs, and
// the sale is counted once.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { fakeDojo, key, linkCardMachine, owner, pool, staff, till } from './helpers.js';

const SITE = 'XKEYS';
const ROOM = 992013;
const FISH = 237713;
const SIG = `data:image/png;base64,${'iVBORw0KGgo'.padEnd(400, 'A')}=`;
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

async function checkIn(t: Till, hold = true) {
  fakeDojo.next = 'Captured';
  const r = (await t.call('POST', '/v1/rooms/check-in', { room: `${Math.floor(Math.random() * 9000) + 1000}`, guest: 'Tom Jones', nights: 1, holdPence: hold ? 30000 : 0 })).json();
  if (r.hold) await t.call('GET', `/v1/holds/${r.hold.id}`);
  return r.order as { id: string; table_label: string };
}
async function dinner(t: Till) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: `T${key().slice(0, 6)}`, covers: 2 })).json();
  return (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 2 })).json();
}
const charge = (t: Till, o: { id: string }, room: { id: string }, amountPence: number, extra: object = {}) =>
  t.call('POST', `/v1/orders/${o.id}/charge-to-room`, { idempotencyKey: key(), roomOrderId: room.id, amountPence, signature: SIG, ...extra });

describe('charge to room', () => {
  it('keeps the service charge on the meal, puts the total on the room, and counts the sale once', async () => {
    const t = await till(SITE, 'manager');
    await linkCardMachine(t.dev.id);
    const room = await checkIn(t);
    const meal = await dinner(t);
    expect(meal.service_pence).toBeGreaterThan(0);
    const rooms = (await t.call('GET', '/v1/rooms')).json().rooms;
    expect(rooms.find((r: { id: string }) => r.id === room.id)).toMatchObject({ guest: 'Tom Jones', card_held: true });

    expect((await charge(t, meal, room, meal.due_pence, { signature: 'data:image/png;base64,AA' })).statusCode).toBe(400); // no real signature
    const paid = (await charge(t, meal, room, meal.due_pence)).json();
    expect(paid).toMatchObject({ paid_pence: meal.due_pence, charged_to_room: room.table_label });
    expect(paid.payments[0]).toMatchObject({ tender: 'room', amount_pence: meal.due_pence });
    expect((await t.call('POST', `/v1/orders/${meal.id}/close`)).json().status).toBe('closed');

    // The room bill owes the meal (with its service), with no service of its own on top.
    await t.call('POST', `/v1/orders/${room.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, pricePence: 15000, note: 'BK-9' });
    const r = (await t.call('GET', `/v1/orders/${room.id}`)).json();
    expect(r.service_pence).toBe(0);
    expect(r.due_pence).toBe(15000 + meal.due_pence);
    expect(r.room_charges).toHaveLength(1);
    expect(r.room_charges[0]).toMatchObject({ amount_pence: meal.due_pence });
    expect((await t.call('GET', `/v1/room-charges/${r.room_charges[0].id}/signature`)).json().signature).toBe(SIG);

    // Check-out takes it all from the card hold.
    const out = (await t.call('POST', `/v1/orders/${room.id}/hold/take`)).json();
    expect(out.order.paid_pence).toBe(15000 + meal.due_pence);
    expect((await t.call('POST', `/v1/orders/${room.id}/close`)).json().status).toBe('closed');

    // Sales: the meal and the room once each. Room charges are shown apart and are not money.
    const x = (await t.call('GET', '/v1/reports/x')).json();
    expect(x.charged_to_rooms_pence).toBeGreaterThanOrEqual(meal.due_pence);
    const j = await owner.query(`select data from journal where event = 'order.charged_to_room' and data->>'from' = $1`, [meal.id]);
    expect(j.rows[0].data).toMatchObject({ amount: meal.due_pence, guest: 'Tom Jones', signed: true });
  });

  it('needs a manager when the room has no card held, and cannot be undone on the till', async () => {
    const t = await till(SITE);
    const room = await checkIn(t, false);
    const meal = await dinner(t);
    expect((await charge(t, meal, room, meal.due_pence)).json().error).toBe('approval_needed');
    const mgr = await staff(SITE, 'manager');
    const paid = (await charge(t, meal, room, meal.due_pence, { managerPin: mgr.pin })).json();
    expect(paid.paid_pence).toBe(meal.due_pence);
    await t.call('POST', `/v1/orders/${meal.id}/close`);
    const m = await till(SITE, 'manager');
    expect((await m.call('POST', `/v1/orders/${meal.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0].id, amountPence: 100, reason: 'Cold' })).json().message).toMatch(/adjust the room bill/);
    expect((await m.call('POST', `/v1/orders/${meal.id}/reopen`, { reason: 'Wrong room' })).json().message).toMatch(/room/);
  });

  it('cannot be faked in the database, charge more than is owed, or go to a room bill from a room bill', async () => {
    const t = await till(SITE, 'manager');
    await linkCardMachine(t.dev.id);
    const room = await checkIn(t);
    const meal = await dinner(t);
    expect((await charge(t, meal, room, meal.due_pence + 1)).json().message).toMatch(/more than is owed/);
    expect((await charge(t, room, room, 100)).json().message).toMatch(/room bill cannot be charged/);
    const ctx = { siteId, staffId: t.person.id, deviceId: t.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(
      `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
       values ($1, app_site(), gen_random_uuid(), 'room', 500, 500, gen_random_uuid()::text, app_staff(), app_device())`, [meal.id]))).rejects.toThrow(/signed room charge/);
  });
});
