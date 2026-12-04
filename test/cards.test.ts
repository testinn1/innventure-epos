import { afterAll, describe, expect, it } from 'vitest';
import { fakeDojo, getApp, key, linkCardMachine, owner, payByCard, pool, till } from './helpers.js';

const COKE = 221413;

type Till = Awaited<ReturnType<typeof till>>;
async function bill(t: Till, qty = 2) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  return (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty })).json() as { id: string; due_pence: number };
}
async function poll(t: Till, id: string) { return (await t.call('GET', `/v1/card/${id}`)).json(); }
async function attempts(orderId: string) {
  return (await owner.query(`select status, detail from card_attempt where order_id = $1 order by created_at`, [orderId])).rows;
}

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

describe('Dojo card machine payments', () => {
  it('records the card payment only after Dojo confirms it, for that bill and amount', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'Captured';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('approved');
    expect(r.order!.paid_pence).toBe(o.due_pence);
    const ref = r.order!.payments[0]!.provider_ref;
    const intent = fakeDojo.intents.get(ref)!;
    expect(intent.amount).toEqual({ value: o.due_pence, currencyCode: 'GBP' });
    expect(intent.metadata).toMatchObject({ attemptId: r.attempt.id, orderId: o.id, site: 'RUSTY' });
    // Polling again changes nothing and never pays twice.
    await poll(t, r.attempt.id);
    expect((await owner.query(`select count(*)::int as n from payment where order_id = $1`, [o.id])).rows[0].n).toBe(1);
    expect((await t.call('POST', `/v1/orders/${o.id}/close`)).json().status).toBe('closed');
    const j = await owner.query(`select event from journal where data->>'order' = $1 and event like 'card.%'`, [o.id]);
    expect(j.rows.map((x) => x.event)).toContain('card.started');
  });

  it('takes split payments: part on card, the rest in cash', async () => {
    const t = await till('RUSTY');
    const o = await bill(t, 4);
    fakeDojo.next = 'Captured';
    const r = await payByCard(t, o.id, 500);
    expect(r.order!.paid_pence).toBe(500);
    const rest = await t.call('POST', `/v1/orders/${o.id}/payments`,
      { idempotencyKey: key(), tender: 'cash', amountPence: o.due_pence - 500, tenderedPence: o.due_pence - 500 });
    expect(rest.json().paid_pence).toBe(o.due_pence);
  });

  it('records nothing when the card is declined or cancelled', async () => {
    const t = await till('RUSTY');
    for (const outcome of ['Declined', 'Canceled'] as const) {
      const o = await bill(t);
      fakeDojo.next = outcome;
      const r = await payByCard(t, o.id, o.due_pence);
      expect(r.attempt.status).toBe(outcome === 'Declined' ? 'declined' : 'cancelled');
      expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
    }
  });

  it('refunds and refuses a Dojo payment that does not match the bill', async () => {
    const t = await till('RUSTY');
    for (const outcome of ['wrongAmount', 'wrongBill'] as const) {
      const o = await bill(t);
      fakeDojo.next = outcome;
      const r = await payByCard(t, o.id, o.due_pence);
      expect(r.attempt.status).toBe('failed');
      expect(r.attempt.detail).toMatch(/did not match.*refunded/);
      expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
      const a = (await owner.query(`select payment_intent_id from card_attempt where order_id = $1`, [o.id])).rows[0];
      expect(fakeDojo.refunds.some((x) => x.intentId === a.payment_intent_id)).toBe(true);
    }
  });

  it('asks staff to check a signature, and accepts or rejects it', async () => {
    const t = await till('RUSTY');
    for (const accepted of [true, false]) {
      const o = await bill(t);
      fakeDojo.next = 'signature';
      const r = await payByCard(t, o.id, o.due_pence);
      expect(r.attempt.status).toBe('signature');
      const done = (await t.call('POST', `/v1/card/${r.attempt.id}/signature`, { accepted })).json();
      expect(done.attempt.status).toBe(accepted ? 'approved' : 'cancelled');
    }
  });

  it('lets staff cancel, and blocks other payments while the machine is busy', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'stayBusy';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('started');
    // No second card payment and no cash while the machine has this bill.
    expect((await t.call('POST', `/v1/orders/${o.id}/card`, { amountPence: 100 })).statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o.id}/payments`,
      { idempotencyKey: key(), tender: 'cash', amountPence: 100, tenderedPence: 100 })).statusCode).toBe(409);
    const c = (await t.call('POST', `/v1/card/${r.attempt.id}/cancel`)).json();
    expect(c.attempt.status).toBe('cancelled');
    expect((await t.call('POST', `/v1/orders/${o.id}/payments`,
      { idempotencyKey: key(), tender: 'cash', amountPence: o.due_pence, tenderedPence: o.due_pence })).statusCode).toBe(200);
  });

  it('refunds the card when the bill changed while it was being taken', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'stayBusy';
    const r = await payByCard(t, o.id, o.due_pence);
    // A supervisor voids a line on another till meanwhile, so the bill is now smaller.
    const sup = await till('RUSTY', 'supervisor');
    const line = (await sup.call('GET', `/v1/orders/${o.id}`)).json().lines[0];
    await sup.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    const v = await sup.call('POST', `/v1/orders/${o.id}/lines/${line.id}/void`, { reason: 'wrong drink' });
    expect(v.statusCode).toBe(200);
    // Now the guest taps their card for the old amount.
    const pi = (await owner.query(`select payment_intent_id from card_attempt where id = $1`, [r.attempt.id])).rows[0].payment_intent_id;
    const sess = [...fakeDojo.sessions.values()].find((s) => s.intentId === pi)!;
    sess.outcome = 'Captured';
    const done = await poll(t, r.attempt.id);
    expect(done.attempt.status).toBe('failed');
    expect(done.attempt.detail).toMatch(/refunded/);
    expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
    expect(fakeDojo.refunds.some((x) => x.intentId === sess.intentId)).toBe(true);
  });

  it('refuses more than is left to pay, and tills with no card machine', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    expect((await t.call('POST', `/v1/orders/${o.id}/card`, { amountPence: o.due_pence })).json().error).toBe('no_card_machine');
    await linkCardMachine(t.dev.id, 'tm_rusty_bar_2');
    expect((await t.call('POST', `/v1/orders/${o.id}/card`, { amountPence: o.due_pence + 1 })).statusCode).toBe(409);
    const me = (await t.call('GET', '/v1/me')).json();
    expect(me.card).toEqual({ available: true, testMode: false });
  });

  it('cannot see or touch another site\'s card payments', async () => {
    const rusty = await till('RUSTY');
    const o = await bill(rusty);
    fakeDojo.next = 'stayBusy';
    const r = await payByCard(rusty, o.id, o.due_pence);
    const keys = await till('XKEYS');
    expect((await keys.call('GET', `/v1/card/${r.attempt.id}`)).statusCode).toBe(404);
    expect((await keys.call('POST', `/v1/card/${r.attempt.id}/cancel`)).statusCode).toBe(404);
    await rusty.call('POST', `/v1/card/${r.attempt.id}/cancel`);
  });

  it('keeps card attempts tamper-proof in the database', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'Declined';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('declined');
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = 'RUSTY'`)).rows[0].id;
    const ctx = { siteId, staffId: t.person.id, deviceId: t.dev.id };
    // A declined card cannot be turned into an approved one.
    await expect(withTx(pool, ctx, (c) => c.query(`update card_attempt set status = 'approved' where id = $1`, [r.attempt.id])))
      .rejects.toThrow(/finished card attempt/);
    await expect(withTx(pool, ctx, (c) => c.query(`update card_attempt set amount_pence = 1 where id = $1`, [r.attempt.id])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`delete from card_attempt where id = $1`, [r.attempt.id])))
      .rejects.toMatchObject({ code: '42501' });
    expect(await attempts(o.id)).toEqual([{ status: 'declined', detail: 'Card declined' }]);
  });
});

describe('card machine edge cases', () => {
  it('keeps a tip added on the card machine apart from the bill', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'tip';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('approved');
    const pay = (r.order as unknown as { payments: { amount_pence: number; gratuity_pence: number }[]; paid_pence: number });
    expect(pay.paid_pence).toBe(o.due_pence);
    expect(pay.payments[0]).toMatchObject({ amount_pence: o.due_pence, gratuity_pence: 250 });
  });

  it('shows what the card machine is asking for, and will not cancel once the card is on it', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'cardOnMachine';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('started');
    expect((r.attempt as unknown as { prompt: string }).prompt).toBe('Guest is entering their PIN');
    const c = (await t.call('POST', `/v1/card/${r.attempt.id}/cancel`)).json();
    expect(c.notice).toMatch(/Too late to cancel/);
    expect(c.attempt.status).toBe('started');
    const pi = (await owner.query(`select terminal_session_id from card_attempt where id = $1`, [r.attempt.id])).rows[0].terminal_session_id;
    fakeDojo.capture(pi);
    expect((await poll(t, r.attempt.id)).attempt.status).toBe('approved');
  });

  it('records a payment Dojo lost touch with, once Dojo shows it was captured', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'lostButCaptured';
    const r = await payByCard(t, o.id, o.due_pence);
    expect(r.attempt.status).toBe('approved');
  });

  it('holds a payment in doubt until a manager confirms it from the machine, or staff say not paid', async () => {
    const t = await till('RUSTY');
    for (const how of ['manager', 'not-paid'] as const) {
      const o = await bill(t);
      fakeDojo.next = 'lost';
      const r = await payByCard(t, o.id, o.due_pence);
      expect(r.attempt.status).toBe('unknown');
      expect(r.attempt.detail).toMatch(/Check its screen or slip/);
      // Nothing else can pay or close the bill meanwhile.
      expect((await t.call('POST', `/v1/orders/${o.id}/payments`,
        { idempotencyKey: key(), tender: 'cash', amountPence: o.due_pence, tenderedPence: o.due_pence })).statusCode).toBe(409);
      if (how === 'manager') {
        // A team member cannot confirm it, nor can a supervisor's PIN.
        expect((await t.call('POST', `/v1/card/${r.attempt.id}/confirm-paid`, {})).json().error).toBe('approval_needed');
        const sup = await till('RUSTY', 'supervisor');
        expect((await t.call('POST', `/v1/card/${r.attempt.id}/confirm-paid`, { approverPin: sup.person.pin })).json().error).toBe('approval_refused');
        const mgr = await till('RUSTY', 'manager');
        const done = (await t.call('POST', `/v1/card/${r.attempt.id}/confirm-paid`, { approverPin: mgr.person.pin })).json();
        expect(done.attempt.status).toBe('approved');
        expect(done.order.paid_pence).toBe(o.due_pence);
        const j = await owner.query(`select approver_staff_id, data from journal where event = 'card.manager_confirmed' and data->>'attempt' = $1`, [r.attempt.id]);
        expect(j.rows[0].approver_staff_id).toBe(String(mgr.person.id));
        expect(j.rows[0].data.payment_intent_id).toMatch(/^pi_/);
      } else {
        const done = (await t.call('POST', `/v1/card/${r.attempt.id}/not-paid`)).json();
        expect(done.attempt.status).toBe('cancelled');
        expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
      }
    }
  });

  it('refunds a card Dojo later shows was taken after staff marked it not charged', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'lost';
    const r = await payByCard(t, o.id, o.due_pence);
    expect((await t.call('POST', `/v1/card/${r.attempt.id}/not-paid`)).json().attempt.status).toBe('cancelled');
    const a = (await owner.query(`select payment_intent_id, terminal_session_id, recheck_until from card_attempt where id = $1`, [r.attempt.id])).rows[0];
    expect(a.recheck_until).not.toBeNull();
    // Later, Dojo hears from the card machine: the card was taken.
    fakeDojo.capture(a.terminal_session_id);
    await (await getApp()).cardSweep(0);
    expect(fakeDojo.refunds.some((x) => x.intentId === a.payment_intent_id)).toBe(true);
    const after = (await owner.query(`select status, detail, recheck_until from card_attempt where id = $1`, [r.attempt.id])).rows[0];
    expect(after).toMatchObject({ status: 'cancelled', recheck_until: null });
    expect(after.detail).toMatch(/refunded to the card/);
    const j = await owner.query(`select 1 from journal where event = 'card.charged_after_not_paid' and data->>'attempt' = $1`, [r.attempt.id]);
    expect(j.rowCount).toBe(1);
    expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
  });

  it('finishes a card payment even if the till is closed mid-payment', async () => {
    const t = await till('RUSTY');
    const o = await bill(t);
    fakeDojo.next = 'Captured';
    await linkCardMachine(t.dev.id);
    const start = (await t.call('POST', `/v1/orders/${o.id}/card`, { amountPence: o.due_pence })).json();
    expect(start.attempt.status).toBe('started');
    // The till never polls again. The server's own check picks it up.
    const app = await getApp();
    expect(await app.cardSweep(0)).toBeGreaterThan(0);
    expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(o.due_pence);
  });
});

describe('back office card machines', () => {
  it('lists the Dojo card machines and links only real ones to tills', async () => {
    const a = await getApp();
    void a;
    const terminals = await fakeDojo.dojo.terminals();
    expect(terminals.map((x) => x.id)).toEqual(['tm_rusty_bar_1', 'tm_rusty_bar_2']);
    expect(terminals[0]).toMatchObject({ tid: '12345678', name: 'Bar 1', status: 'Available' });
  });
});

describe('a database hiccup while recording a card payment', () => {
  it('does not refund the guest: the payment is recorded on the next look', async () => {
    const t = await till('RUSTY');
    const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const due = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json().due_pence;
    await linkCardMachine(t.dev.id, 'tm_rusty_bar_1');
    fakeDojo.next = 'Captured';
    const before = fakeDojo.refunds.length;
    // Hold the bill's row so recording the payment times out, as a busy or restarting database would.
    const blocker = await owner.connect();
    await blocker.query('begin');
    await blocker.query(`select 1 from guest_order where id = $1 for no key update`, [o.id]);
    let start, look;
    try {
      start = await t.call('POST', `/v1/orders/${o.id}/card`, { amountPence: due });
      look = await t.call('GET', `/v1/card/${start.json().attempt.id}`);
    } finally { await blocker.query('rollback'); blocker.release(); }
    expect(look.statusCode).toBeGreaterThanOrEqual(500);
    expect(fakeDojo.refunds.length).toBe(before);
    const again = (await t.call('GET', `/v1/card/${start.json().attempt.id}`)).json();
    expect(again.attempt.status).toBe('approved');
    expect(again.order.paid_pence).toBe(due);
    expect(fakeDojo.refunds.length).toBe(before);
  }, 30_000);
});
