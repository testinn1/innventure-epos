import { afterAll, describe, expect, it } from 'vitest';
import { fakeDojo, key, owner, payByCard, pool, till } from './helpers.js';

const COKE = 221413;
type Till = Awaited<ReturnType<typeof till>>;

async function closedBill(t: Till, tender: 'cash' | 'card', qty = 2) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  const cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty })).json();
  if (tender === 'cash') {
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender, amountPence: cur.due_pence, tenderedPence: cur.due_pence });
  } else {
    fakeDojo.next = 'Captured';
    await payByCard(t, o.id, cur.due_pence);
  }
  const closed = (await t.call('POST', `/v1/orders/${o.id}/close`)).json();
  return { id: o.id as string, due: closed.due_pence as number, payment: closed.payments[0] as { id: string; provider_ref: string } };
}

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

describe('refunds', () => {
  it('needs a manager, and never more than was paid', async () => {
    const t = await till('RUSTY');
    const b = await closedBill(t, 'cash');
    const ask = (body: object) => t.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, reason: 'Flat drink', ...body });
    expect((await ask({ amountPence: 100 })).json().error).toBe('approval_needed');
    const sup = await till('RUSTY', 'supervisor');
    expect((await ask({ amountPence: 100, approverPin: sup.person.pin })).json().error).toBe('approval_refused');
    const mgr = await till('RUSTY', 'manager');
    expect((await ask({ amountPence: b.due + 1, approverPin: mgr.person.pin })).statusCode).toBe(409);
    const ok = (await ask({ amountPence: 395, approverPin: mgr.person.pin })).json();
    expect(ok.order.refunds).toHaveLength(1);
    expect(ok.order.refunds[0]).toMatchObject({ tender: 'cash', amount_pence: 395, status: 'done' });
    // The rest can be refunded, but not a penny more.
    expect((await ask({ amountPence: b.due - 395 + 1, approverPin: mgr.person.pin })).statusCode).toBe(409);
    expect((await ask({ amountPence: b.due - 395, approverPin: mgr.person.pin })).statusCode).toBe(200);
    const j = await owner.query(`select approver_staff_id from journal where event = 'refund.done' and data->>'order' = $1`, [b.id]);
    expect(j.rows.map((r) => r.approver_staff_id)).toEqual([String(mgr.person.id), String(mgr.person.id)]);
  });

  it('refunds card payments back through Dojo', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await closedBill(mgr, 'card');
    const r = (await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: 200, reason: 'Wrong price' })).json();
    expect(r.order.refunds[0]).toMatchObject({ tender: 'card', amount_pence: 200, status: 'done' });
    expect(fakeDojo.refunds.some((x) => x.intentId === b.payment.provider_ref && x.amount === 200)).toBe(true);
  });

  it('records a failed card refund, and it does not count', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await closedBill(mgr, 'card');
    fakeDojo.refundFails = true;
    try {
      const r = (await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: b.due, reason: 'Complaint' })).json();
      expect(r.notice).toMatch(/Card refund failed/);
      expect(r.order.refunds[0].status).toBe('failed');
    } finally { fakeDojo.refundFails = false; }
    // The full amount can still be refunded once Dojo accepts it.
    const again = await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: b.due, reason: 'Complaint' });
    expect(again.json().order.refunds[1].status).toBe('done');
  });

  it('only refunds closed bills at the same site', async () => {
    const mgr = await till('RUSTY', 'manager');
    const o = (await mgr.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    await mgr.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 2 });
    const paid = (await mgr.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: 100, tenderedPence: 100 })).json();
    const open = await mgr.call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0].id, amountPence: 100, reason: 'Testing' });
    expect(open.statusCode).toBe(409);
    const b = await closedBill(mgr, 'cash');
    const other = await till('XKEYS', 'manager');
    expect((await other.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: 100, reason: 'Testing' })).statusCode).toBe(404);
  });

  it('cannot be edited or deleted, and shows on the X read with the cash expected', async () => {
    const mgr = await till('RUSTY', 'manager');
    const before = (await mgr.call('GET', '/v1/reports/x')).json();
    const b = await closedBill(mgr, 'cash');
    await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: 300, reason: 'Spilt' });
    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x.refunds_pence - before.refunds_pence).toBe(300);
    expect(x.cash_pence - before.cash_pence).toBe(b.due - 300);
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = 'RUSTY'`)).rows[0].id;
    const ctx = { siteId, staffId: mgr.person.id, deviceId: mgr.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(`update refund set status = 'failed' where order_id = $1`, [b.id]))).rejects.toThrow(/finished refund/);
    await expect(withTx(pool, ctx, (c) => c.query(`delete from refund where order_id = $1`, [b.id]))).rejects.toMatchObject({ code: '42501' });
  });

  it('numbers bills per site, prints the number, and finds any bill by number or dates', async () => {
    const sup = await till('FOREST', 'supervisor');
    const a = await closedBill(sup, 'cash');
    const b = await closedBill(sup, 'cash');
    const oa = (await sup.call('GET', `/v1/orders/${a.id}`)).json();
    const ob = (await sup.call('GET', `/v1/orders/${b.id}`)).json();
    expect(ob.bill_no).toBe(oa.bill_no + 1);
    expect(ob.bill_ref).toBe(`FOREST-${ob.bill_no}`);
    const byRef = (await sup.call('GET', `/v1/bills?ref=${ob.bill_ref}`)).json();
    expect(byRef.bills.map((x: { id: string }) => x.id)).toEqual([b.id]);
    expect((await sup.call('GET', `/v1/bills?ref=${ob.bill_no}`)).json().bills[0].id).toBe(b.id);
    expect((await sup.call('GET', `/v1/bills?ref=RUSTY-${ob.bill_no}`)).statusCode).toBe(404);
    const today = new Date().toISOString().slice(0, 10);
    const byDate = (await sup.call('GET', `/v1/bills?from=2020-01-01&to=${today}`)).json();
    expect(byDate.bills.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect((await sup.call('GET', '/v1/bills')).statusCode).toBe(400);
    expect((await (await till('FOREST')).call('GET', `/v1/bills?ref=${ob.bill_no}`)).statusCode).toBe(403);
  });

  it('refuses refunds on bills closed more than 30 days ago', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await closedBill(mgr, 'cash');
    await owner.query(`begin; set local session_replication_role = replica; update guest_order set closed_at = now() - interval '31 days' where id = $1; commit;`.replace('$1', `'${b.id}'`));
    const r = await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { idempotencyKey: key(), paymentId: b.payment.id, amountPence: 100, reason: 'Too late' });
    expect(r.json().error).toBe('too_old');
  });

  it('refunds only once when the same request is sent twice', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await closedBill(mgr, 'card');
    const body = { idempotencyKey: key(), paymentId: b.payment.id, amountPence: 150, reason: 'Double tap' };
    const before = fakeDojo.refunds.length;
    const [x, y] = await Promise.all([mgr.call('POST', `/v1/orders/${b.id}/refunds`, body), mgr.call('POST', `/v1/orders/${b.id}/refunds`, body)]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 200].sort());
    const again = (await mgr.call('POST', `/v1/orders/${b.id}/refunds`, body)).json();
    expect(again.order.refunds.filter((r: { status: string }) => r.status !== 'failed')).toHaveLength(1);
    expect(fakeDojo.refunds.length - before).toBe(1);
    expect((await mgr.call('POST', `/v1/orders/${b.id}/refunds`, { ...body, amountPence: 200 })).json().error).toBe('key_reused');
  });

  it('lists recent closed bills for supervisors and managers only', async () => {
    expect((await (await till('RUSTY')).call('GET', '/v1/orders/closed')).statusCode).toBe(403);
    const t = await till('RUSTY', 'supervisor');
    const b = await closedBill(t, 'cash');
    const list = (await t.call('GET', '/v1/orders/closed')).json();
    expect(list.orders[0]).toMatchObject({ id: b.id, due_pence: b.due, refunded_pence: 0 });
  });
});
