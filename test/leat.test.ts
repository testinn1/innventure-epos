// Leat on the till: guests, points, rewards, vouchers, gift cards and prepaid, and what cannot be got round.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { sendLeatJobs } from '../src/integrations/leat.js';
import { startFakeLeat } from './fake-leat.js';
import { fakeDojo, key, owner, pool, till, useDeps } from './helpers.js';

const COKE = 221413;   // £3.95
const FISH = 237713;   // £19.50
const SITE = 'RUSTY';
type Till = Awaited<ReturnType<typeof till>>;
type Order = {
  id: string; due_pence: number; paid_pence: number; status: string; leat_contact_label: string | null;
  lines: { id: string; plu: number }[]; discounts: { id: string; name: string }[];
  payments: { id: string; tender: string; amount_pence: number }[];
};

const fake = await startFakeLeat();
useDeps({ leat: fake.leat });
const send = () => sendLeatJobs(pool, fake.leat);
const R = { pint: 0, five: 0, pct: 0 };
let siteId = 0;

beforeAll(async () => {
  siteId = (await owner.query(`update site set leat_shop_uuid = $1 where code = $2 returning id`, [fake.shop.uuid, SITE])).rows[0].id;
  const add = async (code: string, name: string, kind: string, scope: string, pct: number | null, maxPence: number | null) =>
    (await owner.query(
      `insert into discount_rule (code, name, kind, scope, percent_bp, open, max_pence, min_role, needs_note, leat_only)
       values ($1, $2, $3, $4, $5, $6, $7, 'team', false, true) returning id`,
      [code, name, kind, scope, pct, kind === 'amount', maxPence])).rows[0].id as number;
  R.pint = await add('LEAT_PINT', 'Leat free pint', 'comp', 'line', null, 650);
  R.five = await add('LEAT_FIVE', 'Leat £5 off', 'amount', 'bill', null, 500);
  R.pct = await add('LEAT_FOOD20', 'Leat 20% off', 'percent', 'bill', 2000, null);
  await owner.query(`insert into leat_link (kind, leat_uuid, name, rule_id) values ('reward', $1, 'Free pint', $2), ('reward', $3, '£5 off', $4), ('promotion', $5, '20% off', $6)`,
    [fake.rewards[0]!.uuid, R.pint, fake.rewards[1]!.uuid, R.five, fake.promotion.uuid, R.pct]);
});
afterAll(async () => { await fake.close(); await fakeDojo.close(); await pool.end(); await owner.end(); });

async function bill(t: Till, items: [number, number][]): Promise<Order> {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  let cur = o;
  for (const [plu, qty] of items) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty })).json();
  return cur;
}
async function payCash(t: Till, o: { id: string }, amount?: number) {
  const cur = (await t.call('GET', `/v1/orders/${o.id}`)).json() as Order;
  const left = amount ?? cur.due_pence - cur.paid_pence;
  await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: left, tenderedPence: left });
  return (await t.call('POST', `/v1/orders/${o.id}/close`)).json() as Order;
}
const attach = (t: Till, o: { id: string }, contactUuid: string | null) => t.call('POST', `/v1/orders/${o.id}/leat/customer`, { contactUuid });
const ctxOf = (t: Till) => ({ siteId, staffId: t.person.id, deviceId: t.dev.id });

describe('Leat guests and points', () => {
  it('finds a guest by card or email, shows only a masked email, and gives points once the bill is paid', async () => {
    const c = fake.contact({ email: 'mary.smith@example.com' });
    const t = await till(SITE);
    const o = await bill(t, [[FISH, 1], [COKE, 1]]);
    const found = (await t.call('POST', '/v1/leat/find', { code: c.card })).json();
    expect(found).toMatchObject({ uuid: c.uuid, label: 'm***@example.com', credits: 0 });
    expect(JSON.stringify(found)).not.toContain('mary.smith');
    expect((await t.call('POST', '/v1/leat/find', { email: 'MARY.SMITH@example.com' })).json().uuid).toBe(c.uuid);
    expect((await t.call('POST', '/v1/leat/find', { code: 'NOSUCHCARD' })).statusCode).toBe(404);
    expect((await t.call('POST', '/v1/leat/find', { code: "x' or 1=1" })).statusCode).toBe(400);

    // The server looks the guest up itself: a made-up id goes nowhere.
    expect((await attach(t, o, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(409);
    const r = (await attach(t, o, c.uuid)).json();
    expect(r.order.leat_contact_label).toBe('m***@example.com');

    // Nothing goes to Leat until the bill is paid.
    await send();
    expect([...fake.receptions.values()].filter((x) => x.contact === c.uuid)).toHaveLength(0);
    await payCash(t, o);
    await send();
    await send();
    const recs = [...fake.receptions.values()].filter((x) => x.contact === c.uuid);
    expect(recs).toHaveLength(1); // once, however often the queue runs
    expect(recs[0]).toMatchObject({ kind: 'credit', unit_value: 23.45, pos: o.id });
    expect(fake.contacts.get(c.uuid)!.credits).toBe(23);
    const j = await owner.query(`select count(*)::int as n from journal where event = 'leat.points' and data->>'order' = $1`, [o.id]);
    expect(j.rows[0].n).toBe(1);
  });

  it('takes the points back and gives them again when part of the bill is refunded', async () => {
    const c = fake.contact();
    const t = await till(SITE, 'manager');
    const o = await bill(t, [[FISH, 1], [COKE, 1]]);
    await attach(t, o, c.uuid);
    const closed = await payCash(t, o);
    await send();
    expect(fake.contacts.get(c.uuid)!.credits).toBe(23);
    const refund = await t.call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: closed.payments[0]!.id, amountPence: 345, reason: 'Flat drink' });
    expect(refund.statusCode).toBe(200);
    await send();
    expect(fake.contacts.get(c.uuid)!.credits).toBe(20);
    const recs = [...fake.receptions.values()].filter((x) => x.contact === c.uuid);
    expect(recs.map((x) => [x.reversed, x.unit_value])).toEqual([[true, 23.45], [false, 20]]);
  });

  it('keeps training bills out of Leat', async () => {
    const c = fake.contact();
    const t = await till(SITE);
    await owner.query(`update device set training = true where id = $1`, [t.dev.id]);
    const o = await bill(t, [[COKE, 1]]);
    expect((await attach(t, o, c.uuid)).statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o.id}/leat/voucher`, { code: fake.voucher().code })).statusCode).toBe(409);
  });
});

describe('Leat rewards and vouchers', () => {
  it('gives a reward only through Leat, and gives the points back if the discount comes off', async () => {
    const c = fake.contact({ credits: 300 });
    const t = await till(SITE, 'manager');
    const o = await bill(t, [[FISH, 1], [COKE, 1]]);

    // Staff cannot see or give a Leat-only discount themselves.
    const rules = (await t.call('GET', '/v1/discounts/rules')).json().rules as { id: number }[];
    expect(rules.map((r) => r.id)).not.toContain(R.five);
    const direct = await t.call('POST', `/v1/orders/${o.id}/discounts`, { ruleId: R.five, amountPence: 500 });
    expect(direct.statusCode).toBe(403);

    expect((await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[1]!.uuid })).json().error).toBe('no_customer');
    const cust = (await attach(t, o, c.uuid)).json().customer;
    expect(cust.rewards.map((r: { title: string; affordable: boolean }) => [r.title, r.affordable])).toEqual([['Free pint', true], ['£5 off', true]]);

    const after = (await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[1]!.uuid })).json() as Order;
    expect(after.due_pence).toBe(2345 - 500);
    expect(fake.contacts.get(c.uuid)!.credits).toBe(50);
    // A one-item reward needs the item; and Leat says no when there are not enough points.
    expect((await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[0]!.uuid })).statusCode).toBe(400);
    const coke = after.lines.find((l) => l.plu === COKE)!;
    const poor = await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[0]!.uuid, lineId: coke.id });
    expect(poor.statusCode).toBe(409);
    expect(fake.contacts.get(c.uuid)!.credits).toBe(50);

    // A free pint covers a pint, not the fish; Leat gives the points straight back.
    c.credits = 150;
    const fish = after.lines.find((l) => l.plu === FISH)!;
    const steak = await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[0]!.uuid, lineId: fish.id });
    expect(steak.json().message).toMatch(/up to £6.50/);
    expect(c.credits).toBe(150);
    const pint = (await t.call('POST', `/v1/orders/${o.id}/leat/reward`, { rewardUuid: fake.rewards[0]!.uuid, lineId: coke.id })).json() as Order;
    expect(pint.due_pence).toBe(1950 - 500);
    expect(c.credits).toBe(50);
    c.credits = 50;

    // The guest cannot be swapped once a reward is on the bill.
    expect((await attach(t, o, null)).statusCode).toBe(409);

    const removed = (await t.call('POST', `/v1/orders/${o.id}/discounts/${after.discounts[0]!.id}/remove`, {})).json() as Order;
    expect(removed.due_pence).toBe(2345 - 395);
    await send();
    expect(fake.contacts.get(c.uuid)!.credits).toBe(300);
    expect((await owner.query(`select status from leat_claim where order_id = $1 and leat_uuid = $2`, [o.id, fake.rewards[1]!.uuid])).rows[0].status).toBe('released');
    expect((await owner.query(`select status from leat_claim where order_id = $1 and leat_uuid = $2 order by created_at`, [o.id, fake.rewards[0]!.uuid])).rows.map((r) => r.status)).toEqual(['failed', 'done']);
  });

  it('locks a voucher on the bill, uses it in Leat once paid, and only once', async () => {
    const v = fake.voucher();
    const t = await till(SITE, 'manager');
    const o = await bill(t, [[FISH, 1]]);
    const r = (await t.call('POST', `/v1/orders/${o.id}/leat/voucher`, { code: v.code })).json() as Order;
    expect(r.due_pence).toBe(1950 - 390);
    expect(v.lockKey).not.toBeNull();
    const o2 = await bill(t, [[FISH, 1]]);
    expect((await t.call('POST', `/v1/orders/${o2.id}/leat/voucher`, { code: v.code })).statusCode).toBe(409);
    expect((await t.call('POST', `/v1/orders/${o2.id}/leat/voucher`, { code: 'VNOSUCH' })).statusCode).toBe(404);

    await payCash(t, o);
    expect(v.redeemed).toBe(false);
    await send();
    expect(v.redeemed).toBe(true);
    const again = await t.call('POST', `/v1/orders/${o2.id}/leat/voucher`, { code: v.code });
    expect(again.json().error).toBe('used');
  });

  it('gives a voucher back in Leat when its discount is removed', async () => {
    const v = fake.voucher();
    const t = await till(SITE, 'manager');
    const o = await bill(t, [[FISH, 1]]);
    const r = (await t.call('POST', `/v1/orders/${o.id}/leat/voucher`, { code: v.code })).json() as Order;
    await t.call('POST', `/v1/orders/${o.id}/discounts/${r.discounts[0]!.id}/remove`, {});
    await send();
    expect(v.lockKey).toBeNull();
    expect(v.redeemed).toBe(false);
  });
});

describe('Leat gift cards and prepaid', () => {
  it('checks the balance, takes the money in Leat first, and refunds back onto the card', async () => {
    const g = fake.giftcard(1000);
    const t = await till(SITE, 'manager');
    const o = await bill(t, [[FISH, 1]]);
    expect((await t.call('POST', '/v1/leat/giftcard', { code: g.hash })).json()).toMatchObject({ balancePence: 1000, active: true });
    const pay = (amountPence: number, idempotencyKey = key()) => t.call('POST', `/v1/orders/${o.id}/leat/giftcard/pay`, { code: g.hash, amountPence, idempotencyKey });
    expect((await pay(1950)).json().error).toBe('balance');
    const k = key();
    const paid = (await pay(1000, k)).json() as Order;
    expect(paid.paid_pence).toBe(1000);
    expect(paid.payments[0]).toMatchObject({ tender: 'giftcard', amount_pence: 1000 });
    expect(g.cents).toBe(0);
    await pay(1000, k); // the same tap twice: taken once
    expect(fake.transactions.filter((x) => x.card === g.hash)).toHaveLength(1);

    const closed = await payCash(t, o);
    expect(closed.status).toBe('closed');
    const refund = (await t.call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0]!.id, amountPence: 400, reason: 'Overcharged' })).json();
    expect(refund.notice).toBeUndefined();
    expect(g.cents).toBe(400);
    expect((await owner.query(`select status, tender from refund where id = $1`, [refund.refundId])).rows[0]).toEqual({ status: 'done', tender: 'giftcard' });
    const x = (await t.call('GET', '/v1/reports/x')).json();
    expect(x.payments.some((p: { tender: string }) => p.tender === 'giftcard')).toBe(true);
  });

  it('takes prepaid balance only from the guest on the bill', async () => {
    const c = fake.contact({ prepaid: 2000 });
    const t = await till(SITE);
    const o = await bill(t, [[COKE, 1]]);
    const pay = () => t.call('POST', `/v1/orders/${o.id}/leat/prepaid/pay`, { amountPence: 395, idempotencyKey: key() });
    expect((await pay()).json().error).toBe('no_customer');
    await attach(t, o, c.uuid);
    const r = (await pay()).json() as Order;
    expect(r.payments[0]).toMatchObject({ tender: 'prepaid', amount_pence: 395 });
    expect(fake.contacts.get(c.uuid)!.prepaid).toBe(1605);
  });

  it('holds a payment Leat never answered for a manager to check, and takes nothing else meanwhile', async () => {
    const g = fake.giftcard(5000);
    const t = await till(SITE);
    const o = await bill(t, [[COKE, 1]]);
    fake.state.hang = true;
    const r = await t.call('POST', `/v1/orders/${o.id}/leat/giftcard/pay`, { code: g.hash, amountPence: 395, idempotencyKey: key() });
    fake.state.hang = false;
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe('leat_unknown');
    const lp = (await owner.query(`select id, status from leat_payment where order_id = $1`, [o.id])).rows[0];
    expect(lp.status).toBe('unknown');
    expect((await t.call('GET', `/v1/orders/${o.id}`)).json().paid_pence).toBe(0);
    expect((await t.call('POST', `/v1/orders/${o.id}/leat/giftcard/pay`, { code: g.hash, amountPence: 395, idempotencyKey: key() })).json().error).toBe('leat_payment_open');
    // Staff cannot settle it themselves, not even straight in the database.
    await expect(withTx(pool, ctxOf(t), (c) => c.query(`update leat_payment set status = 'failed' where id = $1`, [lp.id]))).rejects.toThrow(/manager must check/);
    await expect(withTx(pool, ctxOf(t), (c) => c.query(`select leat_payment_resolve($1, 'not taken')`, [lp.id]))).rejects.toThrow(/signed-in manager/);
  });

  it('refuses gift card payments and Leat discounts that Leat did not give', async () => {
    const t = await till(SITE);
    const o = await bill(t, [[FISH, 1]]);
    await expect(withTx(pool, ctxOf(t), (c) => c.query(
      `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
       values ($1, app_site(), gen_random_uuid(), 'giftcard', 1950, 1950, gen_random_uuid()::text, app_staff(), app_device())`, [o.id]))).rejects.toThrow(/confirmed by Leat/);
    await expect(withTx(pool, ctxOf(t), (c) => c.query(
      `insert into order_discount (order_id, site_id, rule_id, name, kind, added_by) values ($1, app_site(), $2, '', '', app_staff())`, [o.id, R.pct]))).rejects.toThrow(/Leat reward or voucher/);
    // A claim from another bill cannot be borrowed.
    const other = await bill(t, [[FISH, 1]]);
    const v = fake.voucher();
    await t.call('POST', `/v1/orders/${other.id}/leat/voucher`, { code: v.code });
    const claim = (await owner.query(`select id from leat_claim where order_id = $1`, [other.id])).rows[0].id;
    await expect(withTx(pool, ctxOf(t), (c) => c.query(
      `insert into order_discount (order_id, site_id, rule_id, name, kind, added_by, leat_claim_id) values ($1, app_site(), $2, '', '', app_staff(), $3)`, [o.id, R.pct, claim]))).rejects.toThrow(/Leat reward or voucher/);
  });
});
