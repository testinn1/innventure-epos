// Courses, notes and service charge: what staff can do, and what they cannot get round.
import { afterAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { getApp, key, owner, pool, staff, till } from './helpers.js';

const COKE = 221413;
const FISH = 237713;   // large
const PEAS = 395113;   // large
const BROWNIE = 234513; // dessert

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

type Till = Awaited<ReturnType<typeof till>>;
async function table(t: Till, items: [number, number, string?][]) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: `C${key().slice(0, 8)}` })).json();
  let last = o;
  for (const [plu, qty, note] of items) {
    const r = await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty, ...(note ? { note } : {}) });
    expect(r.statusCode).toBe(200);
    last = r.json();
  }
  return last;
}
type L = { plu: number; id: string; away_at: string | null; [k: string]: unknown };
const line = (o: { lines: L[] }, plu: number): L => o.lines.find((l) => l.plu === plu)!;

describe('service charge', () => {
  it('adds 10% to table bills only, and leaves exempt items out', async () => {
    const t = await till('RUSTY');
    const o = await table(t, [[FISH, 1], [COKE, 1]]); // 1950 + 395
    expect(o.service_charge_bp).toBe(1000);
    expect(o.service_pence).toBe(235); // 10% of 2345, rounded
    expect(o.due_pence).toBe(2580);

    const bar = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const b = (await t.call('POST', `/v1/orders/${bar.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 1 })).json();
    expect(b.service_pence).toBe(0);
    expect(b.due_pence).toBe(1950);

    await owner.query(`update product set service_charge_exempt = true where plu = $1`, [PEAS]);
    const e = await table(t, [[FISH, 1], [PEAS, 1]]);
    expect(e.service_pence).toBe(195);
    await owner.query(`update product set service_charge_exempt = false where plu = $1`, [PEAS]);
  });

  it('needs a reason and approval to remove, and cannot be raised or put back', async () => {
    const t = await till('RUSTY', 'team');
    const mgr = await staff('RUSTY', 'manager');
    const o = await table(t, [[FISH, 1]]);
    const url = `/v1/orders/${o.id}/service-charge/remove`;
    expect((await t.call('POST', url, { reason: 'Slow service' })).statusCode).toBe(403);
    expect((await t.call('POST', url, { reason: 'Slow service', approverPin: t.person.pin })).statusCode).toBe(403);
    const ok = await t.call('POST', url, { reason: 'Slow service', approverPin: mgr.pin });
    expect(ok.json().due_pence).toBe(1950);

    const j = await owner.query(`select approver_staff_id, data from journal where event = 'order.service_removed' and data->>'order' = $1`, [o.id]);
    expect(Number(j.rows[0].approver_staff_id)).toBe(mgr.id);
    expect(j.rows[0].data.reason).toBe('Slow service');

    const ctx = { siteId: 3, staffId: mgr.id, deviceId: t.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(`update guest_order set service_charge_bp = 1250 where id = $1`, [o.id])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('will not let a void or removal leave more paid than the bill', async () => {
    const t = await till('RUSTY', 'manager');
    const o = await table(t, [[FISH, 1], [COKE, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: o.due_pence });
    const v = await t.call('POST', `/v1/orders/${o.id}/lines/${line(o, COKE).id}/void`, { reason: 'Wrong drink' });
    expect(v.statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o.id}/service-charge/remove`, { reason: 'Slow service' })).statusCode).toBe(409);
  });
});

describe('courses', () => {
  it('sends the whole check, fires drinks and the first course, and holds the rest', async () => {
    const t = await till('RUSTY');
    const o = await table(t, [[COKE, 2], [FISH, 1], [BROWNIE, 1]]);
    const s = (await t.call('POST', `/v1/orders/${o.id}/send`)).json();
    expect(s.lines.every((l: { sent_at: string | null }) => l.sent_at)).toBe(true);
    expect(line(s, COKE).away_at).toBeTruthy();
    expect(line(s, FISH).away_at).toBeTruthy();
    expect(line(s, BROWNIE).away_at).toBeNull();
    expect(s.next_course).toBe('dessert');

    const a = (await t.call('POST', `/v1/orders/${o.id}/away`, {})).json();
    expect(line(a, BROWNIE).away_at).toBeTruthy();
    expect(a.next_course).toBeNull();
    expect((await t.call('POST', `/v1/orders/${o.id}/away`, {})).statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o.id}/send`)).statusCode).toBe(409);
  });

  it('lets an item move course and take a note until the kitchen has it', async () => {
    const t = await till('RUSTY');
    const o = await table(t, [[FISH, 1], [BROWNIE, 1]]);
    const fish = line(o, FISH).id;
    const brownie = line(o, BROWNIE).id;
    const moved = (await t.call('POST', `/v1/orders/${o.id}/lines/${brownie}`, { course: 'large', note: 'With two spoons' })).json();
    expect(line(moved, BROWNIE)).toMatchObject({ course: 'large', note: 'With two spoons' });

    await t.call('POST', `/v1/orders/${o.id}/lines/${fish}`, { course: 'dessert' });
    const s = (await t.call('POST', `/v1/orders/${o.id}/send`)).json();
    expect(line(s, BROWNIE).away_at).toBeTruthy(); // large fired first
    expect(line(s, FISH).away_at).toBeNull();      // moved to dessert, held

    // Sent: note is locked. Held course can still move; a called one cannot.
    expect((await t.call('POST', `/v1/orders/${o.id}/lines/${fish}`, { note: 'Extra chips' })).statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o.id}/lines/${fish}`, { course: 'large' })).statusCode).toBe(200);
    expect((await t.call('POST', `/v1/orders/${o.id}/lines/${brownie}`, { course: 'dessert' })).statusCode).toBe(409);
  });

  it('never lets kitchen times be moved or an edit sneak in a price change', async () => {
    const t = await till('RUSTY', 'manager');
    const o = await table(t, [[FISH, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/send`);
    const fish = line(o, FISH).id;
    const ctx = { siteId: 3, staffId: t.person.id, deviceId: t.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(`update order_line set sent_at = null where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`update order_line set away_at = now() - interval '1 hour' where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`update order_line set course = 'large', unit_price_pence = 1 where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
  });
});
