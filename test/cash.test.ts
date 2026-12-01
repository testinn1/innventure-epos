// Float, lifts and paid outs: who can do them, the cash expected, and the Z read.
import { afterAll, describe, expect, it } from 'vitest';
import { fakeDojo, key, owner, pool, till } from './helpers.js';

const COKE = 221413;   // £3.95
const SITE = 'FOREST';   // a site no other test file closes the day at
type Till = Awaited<ReturnType<typeof till>>;

async function cashSale(t: Till, qty: number) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  const cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty })).json();
  await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: cur.due_pence, tenderedPence: cur.due_pence });
  await t.call('POST', `/v1/orders/${o.id}/close`);
  return cur.due_pence as number;
}
const move = (t: Till, body: object) => t.call('POST', '/v1/cash', { idempotencyKey: key(), ...body });

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

describe('cash in and out of the drawer', () => {
  it('counts float, sales, lifts and paid outs into the cash expected, and the Z read checks it', async () => {
    const mgr = await till(SITE, 'manager');
    const pre = (await mgr.call('GET', '/v1/reports/x')).json();
    expect((await mgr.call('POST', '/v1/reports/z', { countedPence: pre.cash_pence })).statusCode).toBe(200);

    const f = (await move(mgr, { kind: 'float', amountPence: 15000 })).json();
    expect(f.in_drawer_pence).toBe(15000);
    const sales = (await cashSale(mgr, 4)) + (await cashSale(mgr, 2));
    const afterLift = (await move(mgr, { kind: 'lift', amountPence: 10000 })).json();
    expect(afterLift.in_drawer_pence).toBe(15000 + sales - 10000);
    expect(afterLift.printed).toBe(false); // no receipt printer at this site in tests
    const r = (await move(mgr, { kind: 'paid_out', amountPence: 245, reason: 'Milk' })).json();
    const expected = 15000 + sales - 10000 - 245;
    expect(r.in_drawer_pence).toBe(expected);

    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x).toMatchObject({ float_pence: 15000, lifts_pence: 10000, lifts_count: 1, paid_outs_pence: 245, cash_sales_pence: sales, cash_pence: expected });
    expect(x.paid_outs).toEqual([{ reason: 'Milk', pence: 245 }]);

    const z = await mgr.call('POST', '/v1/reports/z', { countedPence: expected });
    expect(z.statusCode).toBe(200);
    // The next period starts empty.
    expect((await mgr.call('GET', '/v1/cash')).json().in_drawer_pence).toBe(0);
  });

  it('carries the standard float over at the Z read, and banks the rest', async () => {
    const mgr = await till(SITE, 'manager');
    await owner.query(`update site set float_pence = 15000 where code = $1`, [SITE]);
    try {
      const pre = (await mgr.call('GET', '/v1/reports/x')).json();
      const z1 = (await mgr.call('POST', '/v1/reports/z', { countedPence: pre.cash_pence, reason: 'tidy' })).json();
      expect(z1.float_left).toBe(Math.min(15000, pre.cash_pence));
      // Top it up to the standard float, then trade.
      if (z1.float_left < 15000) await move(mgr, { kind: 'float', amountPence: 15000 - z1.float_left });
      expect((await mgr.call('GET', '/v1/cash')).json().in_drawer_pence).toBe(15000);
      const sales = await cashSale(mgr, 3);
      const z2 = (await mgr.call('POST', '/v1/reports/z', { countedPence: 15000 + sales })).json();
      expect(z2).toMatchObject({ variance: 0, float_left: 15000, to_bank: sales });
      // The next period opens with the float already in, without anyone entering it.
      const now = (await mgr.call('GET', '/v1/cash')).json();
      expect(now.in_drawer_pence).toBe(15000);
      expect(now.movements[0]).toMatchObject({ kind: 'float', amount_pence: 15000, reason: `Float carried over from Z ${z2.number}` });
      // Short of cash: only what is there stays as the float.
      const z3 = (await mgr.call('POST', '/v1/reports/z', { countedPence: 9000, reason: 'Short, investigating' })).json();
      expect(z3).toMatchObject({ float_left: 9000, to_bank: 0, variance: -6000 });
      expect((await mgr.call('GET', '/v1/cash')).json().in_drawer_pence).toBe(9000);
    } finally {
      await owner.query(`update site set float_pence = 0 where code = $1`, [SITE]);
    }
  });

  it('only the Z read can carry a float over', async () => {
    const mgr = await till(SITE, 'manager');
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
    const z = (await owner.query(`select id from z_report where site_id = $1 order by id desc limit 1`, [siteId])).rows[0].id;
    await expect(withTx(pool, { siteId, staffId: mgr.person.id, deviceId: mgr.dev.id }, (c) => c.query(
      `insert into cash_movement (kind, amount_pence, carried_from_z) values ('float', 100, $1)`, [z]))).rejects.toMatchObject({ code: '42501' });
  });

  it('never lifts more than should be in the drawer, and paid outs need a reason', async () => {
    const mgr = await till(SITE, 'manager');
    const now = (await mgr.call('GET', '/v1/cash')).json().in_drawer_pence;
    const r = await move(mgr, { kind: 'lift', amountPence: now + 1 });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/should be in the drawer/);
    expect((await move(mgr, { kind: 'paid_out', amountPence: 100 })).statusCode).toBe(400);
  });

  it('needs a supervisor, and refuses a team member approving themselves', async () => {
    const t = await till(SITE);
    expect((await move(t, { kind: 'float', amountPence: 5000 })).json().error).toBe('approval_needed');
    expect((await move(t, { kind: 'float', amountPence: 5000, approverPin: t.person.pin })).json().error).toBe('approval_refused');
    expect((await t.call('GET', '/v1/cash')).statusCode).toBe(403);
    const sup = await till(SITE, 'supervisor');
    const ok = await move(t, { kind: 'float', amountPence: 5000, approverPin: sup.person.pin });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().in_drawer_pence).toBeUndefined(); // team members don't see the drawer total
    const j = await owner.query(`select approver_staff_id, actor_staff_id, data from journal where event = 'cash.float' order by seq desc limit 1`);
    expect(j.rows[0]).toMatchObject({ approver_staff_id: String(sup.person.id), actor_staff_id: String(t.person.id) });
  });

  it('records a movement once even if the request is sent twice', async () => {
    const mgr = await till(SITE, 'manager');
    const before = (await mgr.call('GET', '/v1/cash')).json();
    const body = { idempotencyKey: key(), kind: 'float', amountPence: 2500 };
    await mgr.call('POST', '/v1/cash', body);
    const r = (await mgr.call('POST', '/v1/cash', body)).json();
    expect(r.repeat).toBe(true);
    expect(r.in_drawer_pence - before.in_drawer_pence).toBe(2500);
  });

  it('cannot be changed or deleted', async () => {
    const mgr = await till(SITE, 'manager');
    await move(mgr, { kind: 'float', amountPence: 100 });
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
    const ctx = { siteId, staffId: mgr.person.id, deviceId: mgr.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(`update cash_movement set amount_pence = 1`))).rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`delete from cash_movement`))).rejects.toMatchObject({ code: '42501' });
  });
});
