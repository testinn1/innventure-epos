// Accommodation on the till: typed prices with a reference and a limit, and stays paid elsewhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPlan } from '../src/import/tevalis.js';
import { withTx } from '../src/db/pool.js';
import { fakeDojo, key, owner, pool, staff, till } from './helpers.js';

const SITE = 'WELLY';
const ROOM = 990013;
const FISH = 237713;
let siteId = 0;
type Till = Awaited<ReturnType<typeof till>>;

beforeAll(async () => {
  siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
  const p = (await owner.query(
    `insert into product (plu, name, category, vat_code_id, default_course, station, master_price_pence, service_charge_exempt,
                          open_price, open_price_max_pence, accommodation)
     values ($1, 'On Arrival Accommodation', 'Accommodation', 1, 'none', 'none', 0, true, true, 50000, true) returning id`, [ROOM])).rows[0].id;
  await owner.query(`insert into site_product (site_id, product_id, available) values ($1, $2, true)`, [siteId, p]);
});
afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

const open = async (t: Till, table = false) => (await t.call('POST', '/v1/orders', table ? { orderType: 'table', tableLabel: `R${key().slice(0, 6)}`, covers: 2 } : { orderType: 'bar' })).json();
const addRoom = (t: Till, o: { id: string }, body: object) => t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: ROOM, qty: 1, ...body });
const elsewhere = (t: Till, o: { id: string }, body: object) => t.call('POST', `/v1/orders/${o.id}/payments/elsewhere`, { idempotencyKey: key(), via: 'booking_com', ...body });

describe('typed prices', () => {
  it('needs the price and a reference, keeps to the limit, and is journaled with no service charge', async () => {
    const t = await till(SITE);
    const o = await open(t, true);
    expect((await addRoom(t, o, {})).json().message).toMatch(/type the price/);
    expect((await addRoom(t, o, { pricePence: 18900 })).json().message).toMatch(/reference/);
    expect((await addRoom(t, o, { pricePence: 60000, note: 'BK12345' })).json().message).toMatch(/at most £500.00/);
    expect((await addRoom(t, o, { pricePence: 18900, note: 'BK12345', qty: 2 })).statusCode).toBe(409);
    const r = (await addRoom(t, o, { pricePence: 18900, note: 'BK12345 room 4' })).json();
    expect(r.lines[0]).toMatchObject({ unit_price_pence: 18900, note: 'BK12345 room 4' });
    expect(r.service_pence).toBe(0);
    expect(r.due_pence).toBe(18900);
    // Ordinary items keep the back-office price.
    expect((await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 1, pricePence: 100 })).json().message).toMatch(/set in the back office/);
    const j = await owner.query(`select data from journal where event = 'line.typed_price' and data->>'order' = $1`, [o.id]);
    expect(j.rows[0].data).toMatchObject({ pence: 18900, reference: 'BK12345 room 4', plu: ROOM });
  });
});

describe('paid elsewhere', () => {
  it('needs a supervisor, covers only the accommodation, and cannot be refunded on the till', async () => {
    const t = await till(SITE);
    const o = await open(t);
    await addRoom(t, o, { pricePence: 20000, note: 'BDC-998877' });
    const food = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 1 })).json();
    expect(food.elsewhere_left_pence).toBe(20000);

    expect((await elsewhere(t, o, { amountPence: 20000, reference: 'BDC-998877' })).json().error).toBe('approval_needed');
    const sup = await staff(SITE, 'supervisor');
    expect((await elsewhere(t, o, { amountPence: food.due_pence, reference: 'BDC-998877', approverPin: sup.pin })).json().message).toMatch(/only cover the accommodation/);
    expect((await elsewhere(t, o, { amountPence: 20000, reference: 'x', approverPin: sup.pin })).statusCode).toBe(400);
    const paid = (await elsewhere(t, o, { amountPence: 20000, reference: 'BDC-998877', approverPin: sup.pin })).json();
    expect(paid.payments[0]).toMatchObject({ tender: 'elsewhere', paid_via: 'booking_com', provider_ref: 'BDC-998877', amount_pence: 20000 });
    expect(paid.elsewhere_left_pence).toBe(0);
    const j = await owner.query(`select approver_staff_id from journal where event = 'payment.elsewhere' and data->>'order' = $1`, [o.id]);
    expect(Number(j.rows[0].approver_staff_id)).toBe(sup.id);

    // The food is paid at the till as usual; the bill closes.
    const left = paid.due_pence - paid.paid_pence;
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: left, tenderedPence: left });
    expect((await t.call('POST', `/v1/orders/${o.id}/close`)).json().status).toBe('closed');

    const mgr = await till(SITE, 'manager');
    const refund = await mgr.call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0].id, amountPence: 1000, reason: 'Cancelled night' });
    expect(refund.json().message).toMatch(/refund it where it was paid/);

    // On the X read as its own line; the cash in the drawer is only the food.
    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x.payments.find((p: { tender: string }) => p.tender === 'elsewhere').pence).toBeGreaterThanOrEqual(20000);
  });

  it('cannot be recorded straight into the database without the details', async () => {
    const t = await till(SITE);
    const o = await open(t);
    await addRoom(t, o, { pricePence: 15000, note: 'EXP-1' });
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, (c) => c.query(
      `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, paid_via, taken_by, taken_device)
       values ($1, app_site(), gen_random_uuid(), 'elsewhere', 15000, 15000, 'EXP-1', 'expedia', app_staff(), app_device())`, [o.id])))
      .rejects.toThrow(/supervisor or manager/);
  });

  it('is not allowed on training tills', async () => {
    const t = await till(SITE, 'supervisor');
    await owner.query(`update device set training = true where id = $1`, [t.dev.id]);
    const o = await open(t);
    await addRoom(t, o, { pricePence: 15000, note: 'EXP-2' });
    expect((await elsewhere(t, o, { amountPence: 15000, reference: 'EXP-2' })).statusCode).toBe(409);
  });
});

describe('accommodation elsewhere', () => {
  it('is left out of the Workforce sales figures', async () => {
    const t = await till(SITE);
    const o = await open(t);
    await addRoom(t, o, { pricePence: 30000, note: 'WF-1' });
    const day = (await owner.query(`select to_char(added_at at time zone 'Europe/London', 'YYYY-MM-DD') as d, date_bin('15 minutes', added_at, '2000-01-01') as t from order_line where order_id = $1`, [o.id])).rows[0];
    const before = (await owner.query(`select sales_pence from workforce_demand($1, $2::date) where at = $3`, [siteId, day.d, day.t])).rows[0].sales_pence;
    await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 1 });
    const after = (await owner.query(`select sales_pence from workforce_demand($1, $2::date) where at = $3`, [siteId, day.d, day.t])).rows[0].sales_pence;
    expect(Number(after) - Number(before)).toBeGreaterThan(0);
    expect(Number(after) - Number(before)).toBeLessThan(3000); // the fish, not the room
  });

  it('comes in from Tevalis as typed-price accommodation with no service charge', () => {
    const head = 'ProductID,ProductType,ProductGroup,ProductName,PriceGroup,VATRate,Measure,GrossSellPrice,PLU,ServiceChargeExempt,AllowDiscount';
    const csv = [head,
      '1883,Accommodation,Accommodation,On Arrival Accommodation,Innventure,20%,Each,0.0000,"""188313""",False,True',
      '1883,Accommodation,Accommodation,On Arrival Accommodation,Wellington,20%,Each,0.0000,"""188313""",,',
      '3992,Accommodation,Accommodation,Z Bed,Innventure,20%,Each,20.0000,"""399213""",False,True'].join('\n');
    const plan = buildPlan(csv);
    const room = plan.products.find((p) => p.plu === 188313)!;
    expect(room).toMatchObject({ accommodation: true, openPrice: true, exempt: true, course: 'none', station: 'none' });
    expect(plan.products.find((p) => p.plu === 399213)).toMatchObject({ accommodation: true, openPrice: false, masterPence: 2000 });
    expect(plan.issues.filter((i) => i.kind === 'Zero master price')).toHaveLength(0);
  });

  it('keeps £0 prices without warning, and sites without their own price use the Innventure price', () => {
    const head = 'ProductID,ProductType,ProductGroup,ProductName,PriceGroup,VATRate,Measure,GrossSellPrice,PLU,ServiceChargeExempt,AllowDiscount';
    const csv = [head,
      '500,Food,Large Plates,Pie,Innventure,20%,Each,15.0000,"""50013""",False,True',
      '500,Food,Large Plates,Pie,Rusty Gun,20%,Each,16.0000,"""50013""",,',
      '500,Food,Large Plates,Pie,Foresters,20%,Each,15.0000,"""50013""",,',
      '501,Food,Breakfast,Eggs on Toast Hotel,Innventure,20%,Each,0.0000,"""50113""",False,True',
      '501,Food,Breakfast,Eggs on Toast Hotel,Broadway,20%,Each,0.0000,"""50113""",,'].join('\n');
    const plan = buildPlan(csv);
    expect(plan.issues).toHaveLength(0);
    expect(plan.products.find((p) => p.plu === 50113)).toMatchObject({ masterPence: 0 });
    expect(plan.sitePrices).toEqual(expect.arrayContaining([
      { site: 'RUSTY', plu: 50013, pence: 1600 }, { site: 'FOREST', plu: 50013, pence: 1500 }, { site: 'BWAY', plu: 50113, pence: 0 }]));
    expect(plan.summary.siteOverrides).toBe(1); // only the Rusty Gun has its own price
  });
});

