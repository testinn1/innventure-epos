// Discounts, comps and staff meals: who can give them, the money, VAT, and what cannot be got round.
import { afterAll, describe, expect, it } from 'vitest';
import { fakeDojo, key, owner, pool, till } from './helpers.js';

const COKE = 221413;   // £3.95
const FISH = 237713;   // £19.50
type Till = Awaited<ReturnType<typeof till>>;
type Order = {
  id: string; items_pence: number; discount_pence: number; service_pence: number; due_pence: number; paid_pence: number;
  lines: { id: string; plu: number; status: string; discount_pence: number; net_pence: number }[];
  discounts: { id: string; name: string }[];
};

let rules: Record<string, number>;
async function rule(code: string) {
  rules ??= Object.fromEntries((await owner.query(`select code, id from discount_rule`)).rows.map((r) => [r.code, r.id]));
  return rules[code]!;
}
async function bill(t: Till, items: [number, number][], table = false): Promise<Order> {
  const o = (await t.call('POST', '/v1/orders', table ? { orderType: 'table', tableLabel: `D${key().slice(0, 8)}` } : { orderType: 'bar' })).json();
  let cur = o;
  for (const [plu, qty] of items) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty })).json();
  return cur;
}
const give = (t: Till, o: Order, body: object) => t.call('POST', `/v1/orders/${o.id}/discounts`, body);

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

describe('discounts', () => {
  it('lets a supervisor give a staff meal with a note, and works out the money itself', async () => {
    const sup = await till('RUSTY', 'supervisor');
    const o = await bill(sup, [[FISH, 1], [COKE, 1]]);
    expect((await give(sup, o, { ruleId: await rule('STAFF_MEAL') })).json().message).toMatch(/needs a note/);
    const r = (await give(sup, o, { ruleId: await rule('STAFF_MEAL'), note: 'Jo, kitchen', percentBp: 10000 })).json() as Order;
    // The till asked for 100% but the rule is 50%: the rule wins.
    expect(r.discount_pence).toBe(1173); // 50% of 2345, rounded
    expect(r.due_pence).toBe(2345 - 1173);
    expect(r.lines.reduce((s, l) => s + l.discount_pence, 0)).toBe(1173);
    expect(r.lines.reduce((s, l) => s + l.net_pence, 0)).toBe(r.due_pence);
  });

  it('needs a supervisor PIN for a team member, and refuses their own PIN', async () => {
    const t = await till('RUSTY');
    const o = await bill(t, [[FISH, 1]]);
    expect((await give(t, o, { ruleId: await rule('COMP'), lineId: o.lines[0]!.id, note: 'Cold' })).json().error).toBe('approval_needed');
    expect((await give(t, o, { ruleId: await rule('COMP'), lineId: o.lines[0]!.id, note: 'Cold', approverPin: t.person.pin })).json().error).toBe('approval_refused');
    const sup = await till('RUSTY', 'supervisor');
    const r = (await give(t, o, { ruleId: await rule('COMP'), lineId: o.lines[0]!.id, note: 'Cold', approverPin: sup.person.pin })).json() as Order;
    expect(r.due_pence).toBe(0);
    const j = await owner.query(`select approver_staff_id, actor_staff_id from journal where event = 'discount.added' and data->>'order' = $1`, [o.id]);
    expect(j.rows[0]).toEqual({ approver_staff_id: String(sup.person.id), actor_staff_id: String(t.person.id) });
  });

  it('keeps manager-only discounts for managers, and caps open amounts', async () => {
    const sup = await till('RUSTY', 'supervisor');
    const o = await bill(sup, [[FISH, 2]]);
    expect((await give(sup, o, { ruleId: await rule('MANAGER_10') })).json().error).toBe('approval_needed');
    const mgr = await till('RUSTY', 'manager');
    expect((await give(mgr, o, { ruleId: await rule('MONEY_OFF'), amountPence: 6000, note: 'Birthday' })).statusCode).toBe(409);
    expect((await give(mgr, o, { ruleId: await rule('PERCENT'), percentBp: 6000, note: 'Regular' })).statusCode).toBe(409);
    const r = (await give(mgr, o, { ruleId: await rule('MONEY_OFF'), amountPence: 500, note: 'Birthday' })).json() as Order;
    expect(r.due_pence).toBe(3900 - 500);
  });

  it('works out service charge after discounts, and never discounts below zero', async () => {
    const mgr = await till('RUSTY', 'manager');
    const o = await bill(mgr, [[FISH, 1], [COKE, 1]], true);
    expect(o.service_pence).toBe(235);
    let r = (await give(mgr, o, { ruleId: await rule('MANAGER_10') })).json() as Order;
    expect(r.discount_pence).toBe(235);
    expect(r.service_pence).toBe(211); // 10% of 2110
    expect(r.due_pence).toBe(2110 + 211);
    r = (await give(mgr, o, { ruleId: await rule('MONEY_OFF'), amountPence: 5000, note: 'Big' })).json() as Order;
    expect(r.discount_pence).toBe(2345);
    expect(r.due_pence).toBe(0);
  });

  it('cannot leave more paid than the bill, or change a closed bill', async () => {
    const mgr = await till('RUSTY', 'manager');
    const o = await bill(mgr, [[COKE, 2]]);
    await mgr.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 790, tenderedPence: 790 });
    expect((await give(mgr, o, { ruleId: await rule('MANAGER_10') })).statusCode).toBe(409);
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
    expect((await give(mgr, o, { ruleId: await rule('MANAGER_10') })).statusCode).toBe(409);
  });

  it('removes a discount only with the same authority, and journals it', async () => {
    const t = await till('RUSTY');
    const sup = await till('RUSTY', 'supervisor');
    const o = await bill(t, [[FISH, 1]]);
    const r = (await give(t, o, { ruleId: await rule('STAFF_MEAL'), note: 'Sam', approverPin: sup.person.pin })).json() as Order;
    const id = r.discounts[0]!.id;
    expect((await t.call('POST', `/v1/orders/${o.id}/discounts/${id}/remove`, {})).json().error).toBe('approval_needed');
    const back = (await t.call('POST', `/v1/orders/${o.id}/discounts/${id}/remove`, { approverPin: sup.person.pin })).json() as Order;
    expect(back.discounts).toHaveLength(0);
    expect(back.due_pence).toBe(1950);
    const j = await owner.query(`select event from journal where data->>'order' = $1 and event like 'discount.%' order by seq`, [o.id]);
    expect(j.rows.map((x) => x.event)).toEqual(['discount.added', 'discount.removed']);
  });

  it('cannot be forged or edited in the database', async () => {
    const t = await till('RUSTY');
    const o = await bill(t, [[FISH, 1]]);
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = 'RUSTY'`)).rows[0].id;
    const ctx = { siteId, staffId: t.person.id, deviceId: t.dev.id };
    // A team member inserting a manager discount directly, naming themselves as approver.
    await expect(withTx(pool, ctx, (c) => c.query(
      `insert into order_discount (order_id, site_id, rule_id, name, kind, added_by, approved_by)
       values ($1, app_site(), $2, '', '', app_staff(), app_staff())`, [o.id, rules.MANAGER_10])))
      .rejects.toMatchObject({ code: '42501' });
    const mgr = await till('RUSTY', 'manager');
    const r = (await give(mgr, o, { ruleId: await rule('MANAGER_10') })).json() as Order;
    await expect(withTx(pool, ctx, (c) => c.query(`update order_discount set percent_bp = 10000 where id = $1`, [r.discounts[0]!.id])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`update discount_rule set percent_bp = 10000 where code = 'MANAGER_10'`)))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('puts discounts on the X read and VAT on what was actually paid', async () => {
    const mgr = await till('RUSTY', 'manager');
    const before = (await mgr.call('GET', '/v1/reports/x')).json();
    const o = await bill(mgr, [[FISH, 1], [COKE, 1]]);
    const r = (await give(mgr, o, { ruleId: await rule('MANAGER_10') })).json() as Order;
    await mgr.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: r.due_pence, tenderedPence: r.due_pence });
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x.discounts_pence - before.discounts_pence).toBe(235);
    expect(x.total_pence - before.total_pence).toBe(2110);
    const vatGross = (v: { gross_pence: number }[]) => v.reduce((s, y) => s + y.gross_pence, 0);
    expect(vatGross(x.vat) - vatGross(before.vat)).toBe(2110);
  });
});
