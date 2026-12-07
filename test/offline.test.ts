// Stage 3 of offline mode: what the till does when its server cannot reach the internet, and
// cards taken on the card machine by itself, recorded by a manager and matched against Dojo.
import { afterAll, describe, expect, it } from 'vitest';
import { adminCookie, fakeDojo, getApp, key, owner, pool, till, useDeps } from './helpers.js';
import { cloudUnreachable, makeLink } from '../src/sync/link.js';
import { parseDojoCsv, ukTime } from '../src/import/dojo-csv.js';

const COKE = 221413;
const SITE = 'RUSTY';
let up = true;
// A site server whose internet can be switched off for the test.
useDeps({ link: { site: true, online: () => up, lastOk: () => null, downSince: () => (up ? null : new Date('2026-12-07T12:00:00Z')), ok() {}, failed() {} } });
afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

type Till = Awaited<ReturnType<typeof till>>;
async function bill(t: Till, qty = 2) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  let cur = o;
  for (let i = 0; i < qty; i++) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
  return cur as { id: string; due_pence: number };
}
const manual = (t: Till, id: string, body: object) => t.call('POST', `/v1/orders/${id}/payments/manual-card`, { idempotencyKey: key(), ...body });
let refSeq = 1000;
const ref = () => `AUTH${refSeq++}`;

describe('the line to the cloud', () => {
  it('counts as down 20 seconds after the last call that got through, and a refusal is not an outage', () => {
    let now = 1_000_000;
    const l = makeLink(true, () => now);
    expect(l.online()).toBe(false);                 // nothing has got through yet
    l.ok();
    expect(l.online()).toBe(true);
    now += 19_000; expect(l.online()).toBe(true);
    l.failed(); now += 2_000;
    expect(l.online()).toBe(false);
    expect(l.downSince()!.getTime()).toBe(1_019_000);
    l.ok(); expect(l.downSince()).toBeNull();
    expect(makeLink(false).online()).toBe(true);    // the cloud itself is always online
    expect(cloudUnreachable(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(true);
    expect(cloudUnreachable(new Error('The cloud answered 502'))).toBe(true);
    expect(cloudUnreachable(new Error('The cloud refused the upload (409): no'))).toBe(false);
  });

  it('tells the till, and switches off only what needs the internet', async () => {
    const t = await till(SITE);
    up = false;
    try {
      const s = (await (await getApp()).inject({ method: 'GET', url: '/v1/status' })).json();
      expect(s).toMatchObject({ online: false, downSince: '2026-12-07T12:00:00.000Z' });
      const o = await bill(t);
      for (const [url, body] of [
        ['/v1/leat/find', { code: 'ABC' }], [`/v1/orders/${o.id}/card`, { amountPence: 100 }],
        [`/v1/orders/${o.id}/charge-to-room`, {}], [`/v1/orders/${o.id}/email`, { email: 'a@b.co' }],
        ['/v1/rooms/check-in', { room: '4', guest: 'A Guest', nights: 1, holdPence: 10000 }],
      ] as const) {
        const r = await t.call('POST', url, body);
        expect(r.statusCode, url).toBe(503);
        expect(r.json().error).toBe('offline');
      }
      // Checking in without a card hold still works; so do cash and closing the bill.
      expect((await t.call('POST', '/v1/rooms/check-in', { room: `X${key().slice(0, 4)}`, guest: 'A Guest', nights: 1, holdPence: 0 })).statusCode).toBe(200);
      expect((await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: o.due_pence })).statusCode).toBe(200);
      expect((await t.call('POST', `/v1/orders/${o.id}/close`)).statusCode).toBe(200);
    } finally { up = true; }
    expect((await t.call('POST', '/v1/leat/find', { code: 'ABC' })).json().error).not.toBe('offline');
  });
});

describe('card taken on the card machine by itself', () => {
  it('is recorded by a manager only, with the receipt reference and last 4 digits', async () => {
    const t = await till(SITE);
    const sup = await till(SITE, 'supervisor');
    const mgr = await till(SITE, 'manager');
    const o = await bill(t);
    const r1 = ref();
    expect((await manual(t, o.id, { amountPence: o.due_pence, reference: r1, last4: '4242' })).json().error).toBe('approval_needed');
    expect((await manual(t, o.id, { amountPence: o.due_pence, reference: r1, last4: '4242', managerPin: sup.person.pin })).json().error).toBe('approval_refused');
    expect((await manual(t, o.id, { amountPence: o.due_pence, reference: r1, last4: '42', managerPin: mgr.person.pin })).statusCode).toBe(400);
    expect((await manual(t, o.id, { amountPence: o.due_pence, reference: 'a b', last4: '4242', managerPin: mgr.person.pin })).statusCode).toBe(400);
    expect((await manual(t, o.id, { amountPence: o.due_pence + 1, reference: r1, last4: '4242', managerPin: mgr.person.pin })).statusCode).toBe(409);
    const ok = await manual(t, o.id, { amountPence: o.due_pence, reference: r1.toLowerCase(), last4: '4242', managerPin: mgr.person.pin });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().payments[0]).toMatchObject({ tender: 'card_manual', card_ref: r1, card_last4: '4242' });
    expect((await t.call('POST', `/v1/orders/${o.id}/close`)).statusCode).toBe(200);
    const pay = (await owner.query(`select * from payment where order_id = $1`, [o.id])).rows[0];
    expect(pay.approved_by).toBe(String(mgr.person.id));
    const j = (await owner.query(`select approver_staff_id, data from journal where event = 'payment.card_manual' and data->>'order' = $1`, [o.id])).rows[0];
    expect(j).toMatchObject({ approver_staff_id: String(mgr.person.id), data: { reference: r1, last4: '4242' } });
    // The same machine receipt cannot pay a second bill.
    const o2 = await bill(t);
    const again = await manual(mgr, o2.id, { amountPence: o2.due_pence, reference: r1, last4: '4242' });
    expect(again.json().error).toBe('already_recorded');
    // A signed-in manager needs no PIN.
    expect((await manual(mgr, o2.id, { amountPence: o2.due_pence, reference: ref(), last4: '4242' })).statusCode).toBe(200);
  });

  it('cannot be forged past the route, and counts as card everywhere', async () => {
    const t = await till(SITE);
    const o = await bill(t);
    // Straight into the database as the till's role, without a manager: refused.
    await expect(pool.query(`begin; select set_config('app.site_id', (select id::text from site where code = 'RUSTY'), true),
      set_config('app.staff_id', $$${t.person.id}$$, true), set_config('app.device_id', $$${t.dev.id}$$, true);
      insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, card_ref, card_last4, approved_by)
      values ('${o.id}', 1, gen_random_uuid(), 'card_manual', ${o.due_pence}, ${o.due_pence}, 'FORGED1', '1111', ${t.person.id})`)).rejects.toThrow(/manager/);
    await pool.query('rollback').catch(() => {});
    const mgr = await till(SITE, 'manager');
    await manual(mgr, o.id, { amountPence: o.due_pence, reference: ref(), last4: '1111' });
    await t.call('POST', `/v1/orders/${o.id}/close`);
    const sale = (await owner.query(`select indicater_sale($1) as s`, [o.id])).rows[0].s;
    expect(sale.cash_pence).toBe(0);
    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x.payments.find((p: { tender: string }) => p.tender === 'card_manual').pence).toBeGreaterThanOrEqual(o.due_pence);
  });

  it('is not allowed on training tills', async () => {
    const t = await till(SITE, 'manager');
    await owner.query(`update device set training = true where id = $1`, [t.dev.id]);
    const o = await bill(t);
    expect((await manual(t, o.id, { amountPence: o.due_pence, reference: ref(), last4: '1234' })).statusCode).toBe(409);
  });

  it('is refunded at once with a manager, to be given back on the card machine', async () => {
    const mgr = await till(SITE, 'manager');
    const o = await bill(mgr);
    const paid = (await manual(mgr, o.id, { amountPence: o.due_pence, reference: ref(), last4: '5555' })).json();
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
    const r = await mgr.call('POST', `/v1/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: paid.payments[0].id, amountPence: 100, reason: 'Drink was flat' });
    expect(r.statusCode).toBe(200);
    expect(r.json().order.refunds[0]).toMatchObject({ tender: 'card_manual', status: 'done', amount_pence: 100 });
  });
});

describe('matching against Dojo in Home Office', () => {
  it('reads Dojo exports with UK times and pounds, leaving out declined ones', () => {
    const p = parseDojoCsv('Date,Time,Amount,Card Number,Auth Code,Status,TID\n'
      + '07/12/2026,14:05:09,£12.50,************4242,AB12CD,Approved,TID1\n'
      + '07/12/2026,14:06:00,£3.00,****1111,ZZ,Declined,TID1\n'
      + '01/07/2026,09:00,"1,234.00",4444,R2,Approved,TID2\n');
    expect(p.rows).toHaveLength(2);
    expect(p.skipped).toBe(1);
    expect(p.rows[0]).toMatchObject({ amountPence: 1250, last4: '4242', reference: 'AB12CD', terminal: 'TID1', kind: 'sale' });
    expect(p.rows[0]!.at.toISOString()).toBe('2026-12-07T14:05:09.000Z');      // winter: UK time = UTC
    expect(p.rows[1]!.at.toISOString()).toBe('2026-07-01T08:00:00.000Z');      // summer: an hour behind
    expect(p.rows[1]!.amountPence).toBe(123400);
    expect(ukTime('2026-12-07T10:00:00Z')!.toISOString()).toBe('2026-12-07T10:00:00.000Z');
  });

  it('matches by amount, card and time; flags what Dojo has no record of, and Dojo sales on no bill', async () => {
    const mgr = await till('WELLY', 'manager');
    const a = await bill(mgr, 1); const b = await bill(mgr, 3);
    const ra = ref(); const rb = ref();
    const pa = (await manual(mgr, a.id, { amountPence: a.due_pence, reference: ra, last4: '7777' })).json().payments[0];
    const pb = (await manual(mgr, b.id, { amountPence: b.due_pence, reference: rb, last4: '8888' })).json().payments[0];
    // b was recorded three days ago; Dojo has nothing for it.
    await owner.query(`alter table payment disable trigger payment_no_update`);
    await owner.query(`update payment set taken_at = now() - interval '3 days' where id = $1`, [pb.id]);
    await owner.query(`alter table payment enable trigger payment_no_update`);
    const fmt = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).replace(',', '');
    const before = new Date(Date.now() - 5 * 60_000);
    const csv = 'Transaction Date,Amount,Card Number,Auth Code,Status\n'
      + `${fmt(before)},${(a.due_pence / 100).toFixed(2)},****7777,${ra},Approved\n`
      + `${fmt(new Date(Date.now() - 60 * 60_000))},987.65,****9999,STRAY1,Approved\n`;
    const cookie = await adminCookie();
    const app = await getApp();
    const H = { 'x-epos-admin': '1', cookie };
    const up1 = (await app.inject({ method: 'POST', url: '/v1/admin/dojo/upload', headers: H, payload: { csv } })).json();
    expect(up1).toMatchObject({ read: 2, added: 2, matched: 1 });
    // The same file again adds nothing.
    expect((await app.inject({ method: 'POST', url: '/v1/admin/dojo/upload', headers: H, payload: { csv } })).json()).toMatchObject({ added: 0, matched: 0 });
    const from = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    const to = new Date().toISOString().slice(0, 10);
    const rep = (await app.inject({ method: 'GET', url: `/v1/admin/manual-cards?site=WELLY&from=${from}&to=${to}`, headers: H })).json();
    const byId = (id: string) => rep.payments.find((p: { payment_id: string }) => p.payment_id === id);
    expect(byId(pa.id)).toMatchObject({ status: 'matched', dojo_ref: ra });
    expect(byId(pb.id)).toMatchObject({ status: 'missing' });
    expect(rep.unaccounted.map((u: { reference: string }) => u.reference)).toContain('STRAY1');
    // Checked by hand in the Dojo portal: recorded with who did it.
    expect((await app.inject({ method: 'POST', url: `/v1/admin/manual-cards/${pb.id}/checked`, headers: H, payload: { note: 'no' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/v1/admin/manual-cards/${pb.id}/checked`, headers: H, payload: { note: 'Found in Dojo portal, txn 55123' } })).statusCode).toBe(200);
    const rep2 = (await app.inject({ method: 'GET', url: `/v1/admin/manual-cards?site=WELLY&from=${from}&to=${to}`, headers: H })).json();
    expect(rep2.payments.find((p: { payment_id: string }) => p.payment_id === pb.id)).toMatchObject({ status: 'checked', checked_by: 'Test Manager' });
    // Not for tills or the signed-out.
    expect((await app.inject({ method: 'GET', url: `/v1/admin/manual-cards?from=${from}&to=${to}`, headers: { 'x-epos-admin': '1' } })).statusCode).toBe(401);
  });
});
