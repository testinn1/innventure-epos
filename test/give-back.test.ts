// Voiding an item the customer already paid for on an open bill: a manager voids it and the
// difference goes back to the payment it came from, in one step.
import { afterAll, describe, expect, it } from 'vitest';
import { fakeDojo, key, owner, payByCard, pool, till } from './helpers.js';

const COKE = 221413;
type Till = Awaited<ReturnType<typeof till>>;

async function partPaid(t: Till, tender: 'cash' | 'card', qty = 3) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  let cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
  for (let i = 1; i < qty; i++) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
  const each = cur.lines[0].line_total_pence as number;
  const amount = cur.due_pence - Math.floor(each / 2);          // leaves less than one item to pay
  if (tender === 'cash') cur = (await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender, amountPence: amount, tenderedPence: amount })).json();
  else { fakeDojo.next = 'Captured'; await payByCard(t, o.id, amount); }
  const now = (await t.call('GET', `/v1/orders/${o.id}`)).json();
  return { id: o.id as string, line: now.lines[0].id as string, each, order: now };
}

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

describe('void and give back', () => {
  it('a plain void is still refused once paid, so nothing is lost', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await partPaid(mgr, 'cash');
    const r = await mgr.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void`, { reason: 'Customer changed mind' });
    expect(r.statusCode).toBe(409);
  });

  it('needs a manager, voids the item and gives the cash back; then the bill closes as normal', async () => {
    const t = await till('RUSTY');
    const b = await partPaid(t, 'cash');
    const ask = (body: object) => t.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void-and-give-back`, { idempotencyKey: key(), reason: 'Customer changed mind', ...body });
    expect((await ask({})).json().error).toBe('approval_needed');
    const sup = await till('RUSTY', 'supervisor');
    expect((await ask({ approverPin: sup.person.pin })).json().error).toBe('approval_refused');
    const mgr = await till('RUSTY', 'manager');
    const k = key();
    const res = await t.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void-and-give-back`, { idempotencyKey: k, reason: 'Customer changed mind', approverPin: mgr.person.pin });
    expect(res.statusCode).toBe(200);
    const r = res.json();
    const over = b.order.paid_pence - (b.order.due_pence - b.each);
    expect(r.givenBack).toEqual([{ tender: 'cash', amountPence: over }]);
    expect(r.order.lines.find((l: { id: string }) => l.id === b.line).status).toBe('voided');
    expect(r.order.paid_pence).toBe(r.order.due_pence);
    expect(r.order.refunds[0]).toMatchObject({ tender: 'cash', amount_pence: over, status: 'done' });
    // Sent again: nothing more is given back.
    const again = (await t.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void-and-give-back`, { idempotencyKey: k, reason: 'Customer changed mind', approverPin: mgr.person.pin })).json();
    expect(again.order.refunds).toHaveLength(1);
    expect((await t.call('POST', `/v1/orders/${b.id}/close`)).statusCode).toBe(200);
    // IndiCater gets the items that were sold and the cash actually kept: not taken off twice.
    const sale = (await owner.query(`select indicater_sale($1) as s`, [b.id])).rows[0].s;
    const closed = (await t.call('GET', `/v1/orders/${b.id}`)).json();
    expect(sale.cash_pence).toBe(closed.due_pence);
    expect(sale.lines.reduce((a: number, l: { gross_pence: number }) => a + l.gross_pence, 0)).toBe(closed.due_pence - closed.service_pence);
    expect((await owner.query(`select leat_spend_pence($1) as n`, [b.id])).rows[0].n).toBe(closed.items_pence - (closed.discount_pence ?? 0));
    const j = await owner.query(`select approver_staff_id from journal where event = 'refund.done' and data->>'order' = $1`, [b.id]);
    expect(j.rows.map((x) => x.approver_staff_id)).toEqual([String(mgr.person.id)]);
  });

  it('gives back to the card through Dojo', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await partPaid(mgr, 'card');
    const r = (await mgr.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void-and-give-back`, { idempotencyKey: key(), reason: 'Wrong item' })).json();
    expect(r.givenBack[0].tender).toBe('card');
    expect(r.order.refunds[0].status).toBe('done');
    expect(fakeDojo.refunds.some((x) => x.amount === r.givenBack[0].amountPence)).toBe(true);
  });

  it('a failed card give-back leaves the bill overpaid and blocked until given back again', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await partPaid(mgr, 'card');
    fakeDojo.refundFails = true;
    let r;
    try { r = (await mgr.call('POST', `/v1/orders/${b.id}/lines/${b.line}/void-and-give-back`, { idempotencyKey: key(), reason: 'Wrong item' })).json(); }
    finally { fakeDojo.refundFails = false; }
    expect(r.notice).toMatch(/still overpaid/);
    expect(r.order.paid_pence).toBeGreaterThan(r.order.due_pence);
    expect((await mgr.call('POST', `/v1/orders/${b.id}/close`)).statusCode).not.toBe(200);
    const fixed = (await mgr.call('POST', `/v1/orders/${b.id}/give-back`, { idempotencyKey: key() })).json();
    expect(fixed.order.paid_pence).toBe(fixed.order.due_pence);
    expect((await mgr.call('POST', `/v1/orders/${b.id}/give-back`, { idempotencyKey: key() })).statusCode).toBe(409);
  });

  it('the database refuses a give-back larger than the overpayment, or on a bill that is not overpaid', async () => {
    const mgr = await till('RUSTY', 'manager');
    const b = await partPaid(mgr, 'cash');
    const pay = b.order.payments[0].id;
    const attempt = await pool.connect();
    try {
      await attempt.query('begin');
      await attempt.query(`select set_config('app.site_id', (select id::text from site where code = 'RUSTY'), true), set_config('app.staff_id', $1, true), set_config('app.device_id', $2, true)`, [String(mgr.person.id), mgr.dev.id]);
      await expect(attempt.query(
        `insert into refund (order_id, payment_id, site_id, tender, amount_pence, reason, requested_by, approved_by, device_id, status, on_open)
         values ($1, $2, app_site(), 'cash', 100, 'Sneaky', app_staff(), app_staff(), app_device(), 'done', true)`, [b.id, pay])).rejects.toThrow(/overpaid/);
    } finally { await attempt.query('rollback'); attempt.release(); }
  });
});
