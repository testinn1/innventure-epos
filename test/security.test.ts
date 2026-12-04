// Tries the ways someone might cheat the till, and checks each one is stopped.
import { afterAll, describe, expect, it } from 'vitest';
import { cfg, device, getApp, key, owner, pool, signIn, staff, till } from './helpers.js';
import { withTx } from '../src/db/pool.js';
import { MAX_PIN_FAILURES } from '../src/auth.js';

const FISH = 237713;
const COKE = 221413;
const PEAS = 395113;

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

async function openWith(t: Awaited<ReturnType<typeof till>>, items: [number, number][]) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: `T${key().slice(0, 8)}` })).json();
  for (const [plu, qty] of items) {
    const r = await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty });
    expect(r.statusCode).toBe(200);
  }
  return (await t.call('GET', `/v1/orders/${o.id}`)).json();
}

describe('prices come from the back office, never the till', () => {
  it('uses the site price for a PLU and ignores any price the till sends', async () => {
    const rusty = await till('RUSTY');
    const order = await openWith(rusty, [[FISH, 2]]);
    expect(order.lines[0].unit_price_pence).toBe(1950);
    expect(order.items_pence).toBe(3900);

    const cheat = await rusty.call('POST', `/v1/orders/${order.id}/lines`, {
      idempotencyKey: key(), plu: FISH, qty: 1, unitPricePence: 1,
    });
    expect(cheat.statusCode).toBe(400);
  });

  it('charges the same PLU differently at another site', async () => {
    const bway = await till('BWAY');
    const order = await openWith(bway, [[FISH, 1]]);
    expect(order.lines[0].unit_price_pence).toBe(1895);
  });

  it('stops a compromised API editing a price, quantity or deleting a line directly', async () => {
    const rusty = await till('RUSTY');
    const order = await openWith(rusty, [[FISH, 1]]);
    const lineId = order.lines[0].id;
    const ctx = { siteId: 3, staffId: rusty.person.id, deviceId: rusty.dev.id };
    for (const sql of [
      `update order_line set unit_price_pence = 1 where id = $1`,
      `update order_line set qty = 0 where id = $1`,
      `delete from order_line where id = $1`,
    ]) {
      await expect(withTx(pool, ctx, (c) => c.query(sql, [lineId]))).rejects.toMatchObject({ code: '42501' });
    }
    // Even trying to sneak a price in on insert, the database overwrites it.
    await withTx(pool, ctx, (c) => c.query(
      `insert into order_line (order_id, site_id, idempotency_key, product_id, plu, name, qty, unit_price_pence,
         vat_code, vat_rate_bp, service_charge_exempt, course, added_by, added_device)
       select $1, 3, gen_random_uuid(), id, plu, 'free fish', 1, 0, 'ZERO', 0, true, 'large', 1, $2
         from product where plu = $3`, [order.id, rusty.dev.id, FISH]));
    const after = (await rusty.call('GET', `/v1/orders/${order.id}`)).json();
    expect(after.lines.every((l: { unit_price_pence: number; name: string }) => l.unit_price_pence === 1950 && l.name !== 'free fish')).toBe(true);
    expect(after.lines[1].added_by).toBe(String(rusty.person.id));
  });

  it('refuses a sale with nobody signed in, even straight to the database', async () => {
    await expect(withTx(pool, { siteId: 3 }, (c) => c.query(
      `insert into guest_order (site_id, order_type, opened_by, opened_device) values (3, 'bar', 1, gen_random_uuid())`,
    ))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('voids need a second person', () => {
  it('blocks a team member voiding alone or approving with their own PIN', async () => {
    const rusty = await till('RUSTY', 'team');
    const order = await openWith(rusty, [[COKE, 1]]);
    const url = `/v1/orders/${order.id}/lines/${order.lines[0].id}/void`;

    expect((await rusty.call('POST', url, { reason: 'Customer changed mind' })).statusCode).toBe(403);
    expect((await rusty.call('POST', url, { reason: 'Customer changed mind', approverPin: rusty.person.pin })).statusCode).toBe(403);
    const otherTeam = await staff('RUSTY', 'team');
    expect((await rusty.call('POST', url, { reason: 'Customer changed mind', approverPin: otherTeam.pin })).statusCode).toBe(403);
  });

  it('accepts a manager PIN and records who approved it', async () => {
    const rusty = await till('RUSTY', 'team');
    const manager = await staff('RUSTY', 'manager');
    const order = await openWith(rusty, [[COKE, 1], [FISH, 1]]);
    const res = await rusty.call('POST', `/v1/orders/${order.id}/lines/${order.lines[0].id}/void`,
      { reason: 'Rung in twice', approverPin: manager.pin });
    expect(res.statusCode).toBe(200);
    expect(res.json().items_pence).toBe(1950);
    const j = await owner.query(`select actor_staff_id, approver_staff_id, data from journal
      where event = 'line.void' and data->>'line' = $1`, [order.lines[0].id]);
    expect(Number(j.rows[0].actor_staff_id)).toBe(rusty.person.id);
    expect(Number(j.rows[0].approver_staff_id)).toBe(manager.id);
    expect(j.rows[0].data.reason).toBe('Rung in twice');
  });

  it('does not accept a manager PIN from another site', async () => {
    const rusty = await till('RUSTY', 'team');
    const elsewhere = await staff('WELLY', 'manager');
    const order = await openWith(rusty, [[COKE, 1]]);
    const res = await rusty.call('POST', `/v1/orders/${order.id}/lines/${order.lines[0].id}/void`,
      { reason: 'Wrong drink', approverPin: elsewhere.pin });
    expect(res.statusCode).toBe(403);
  });

  it('needs approval to open the drawer without a sale', async () => {
    const rusty = await till('RUSTY', 'team');
    expect((await rusty.call('POST', '/v1/drawer/no-sale', { reason: 'Change for float' })).statusCode).toBe(403);
    const sup = await staff('RUSTY', 'supervisor');
    expect((await rusty.call('POST', '/v1/drawer/no-sale', { reason: 'Change for float', approverPin: sup.pin })).statusCode).toBe(200);
  });
});

describe('money in matches money due', () => {
  it('will not close an unpaid bill, refuses overpayment and gives change on cash', async () => {
    const rusty = await till('RUSTY');
    const order = await openWith(rusty, [[FISH, 1], [PEAS, 1]]); // 1950 + 150 + 10% service = 2310
    expect(order.due_pence).toBe(2310);
    expect((await rusty.call('POST', `/v1/orders/${order.id}/close`)).statusCode).toBe(409);
    const over = await rusty.call('POST', `/v1/orders/${order.id}/payments`,
      { idempotencyKey: key(), tender: 'cash', amountPence: 2311 });
    expect(over.statusCode).toBe(409);
    const cash = await rusty.call('POST', `/v1/orders/${order.id}/payments`,
      { idempotencyKey: key(), tender: 'cash', amountPence: 2310, tenderedPence: 2500 });
    expect(cash.json().payments[0].change_pence).toBe(190);
    const closed = await rusty.call('POST', `/v1/orders/${order.id}/close`);
    expect(closed.json().status).toBe('closed');
    // Nothing can be added to or taken off a closed bill.
    expect((await rusty.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).statusCode).toBe(409);
    expect((await rusty.call('POST', `/v1/orders/${order.id}/lines/${order.lines[0].id}/void`, { reason: 'after close' })).statusCode).not.toBe(200);
  });

  it('never lets the till record a card payment itself', async () => {
    const rusty = await till('RUSTY');
    const a = await openWith(rusty, [[COKE, 1]]);
    const direct = await rusty.call('POST', `/v1/orders/${a.id}/payments`,
      { idempotencyKey: key(), tender: 'card', amountPence: 395, providerRef: 'pi_made_up' });
    expect(direct.statusCode).toBe(400);
    // Even straight into the database as the app, a card payment needs a Dojo-confirmed attempt.
    const siteId = (await owner.query(`select id from site where code = 'RUSTY'`)).rows[0].id;
    await expect(withTx(pool, { siteId, staffId: rusty.person.id, deviceId: rusty.dev.id }, (c) => c.query(
      `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
       values ($1, app_site(), gen_random_uuid(), 'card', 395, 395, 'pi_made_up', app_staff(), app_device())`, [a.id])))
      .rejects.toThrow(/confirmed by Dojo/);
  });

  it('allows only one open bill per table', async () => {
    const rusty = await till('RUSTY');
    const first = await rusty.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'Garden 7' });
    expect(first.statusCode).toBe(200);
    const again = await rusty.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'garden 7' });
    expect(again.statusCode).toBe(409);
    // Even racing past the API check, the database refuses the duplicate.
    await expect(withTx(pool, { siteId: 3, staffId: rusty.person.id, deviceId: rusty.dev.id }, (c) => c.query(
      `insert into guest_order (site_id, order_type, table_label, opened_by, opened_device)
       values (3, 'table', 'GARDEN 7', 1, gen_random_uuid())`))).rejects.toMatchObject({ code: '23505' });
    // Once that bill is closed the table can be used again.
    await rusty.call('POST', `/v1/orders/${first.json().id}/close`);
    expect((await rusty.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'Garden 7' })).statusCode).toBe(200);
  });

  it('adds a line once even if the till retries the same request', async () => {
    const rusty = await till('RUSTY');
    const o = (await rusty.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const body = { idempotencyKey: key(), plu: COKE, qty: 2 };
    await rusty.call('POST', `/v1/orders/${o.id}/lines`, body);
    const again = await rusty.call('POST', `/v1/orders/${o.id}/lines`, body);
    expect(again.json().lines).toHaveLength(1);
    const changed = await rusty.call('POST', `/v1/orders/${o.id}/lines`, { ...body, qty: 1 });
    expect(changed.statusCode).toBe(409);
  });
});

describe('only the right people, on the right tills, at the right site', () => {
  it('lists only this site’s open orders', async () => {
    const rusty = await till('RUSTY');
    const welly = await till('WELLY');
    const mine = await openWith(rusty, [[COKE, 1]]);
    const theirs = await openWith(welly, [[COKE, 1]]);
    const ids = (await rusty.call('GET', '/v1/orders')).json().orders.map((o: { id: string }) => o.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    expect((await rusty.call('GET', '/v1/me')).json().site.code).toBe('RUSTY');
  });

  it('hides another site’s orders', async () => {
    const rusty = await till('RUSTY');
    const welly = await till('WELLY');
    const order = await openWith(rusty, [[COKE, 1]]);
    expect((await welly.call('GET', `/v1/orders/${order.id}`)).statusCode).toBe(404);
    expect((await welly.call('POST', `/v1/orders/${order.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).statusCode).not.toBe(200);
  });

  it('rejects calls without an enrolled device or a session', async () => {
    const app = await getApp();
    expect((await app.inject({ method: 'GET', url: '/v1/menu' })).statusCode).toBe(401);
    const dev = await device('RUSTY');
    expect((await app.inject({ method: 'GET', url: '/v1/menu', headers: { 'x-device-token': dev.token } })).statusCode).toBe(401);
  });

  it('will not let a session be used on a different till', async () => {
    const rusty = await till('RUSTY');
    const other = await device('RUSTY');
    const app = await getApp();
    const res = await app.inject({ method: 'GET', url: '/v1/menu',
      headers: { 'x-device-token': other.token, authorization: `Bearer ${rusty.session}` } });
    expect(res.statusCode).toBe(401);
  });

  it('stops a revoked till and a removed staff member straight away', async () => {
    const t1 = await till('RUSTY');
    await owner.query(`update staff set active = false where id = $1`, [t1.person.id]);
    expect((await t1.call('GET', '/v1/menu')).statusCode).toBe(401);
    const t2 = await till('RUSTY');
    await owner.query(`update device set revoked_at = now() where id = $1`, [t2.dev.id]);
    expect((await t2.call('GET', '/v1/menu')).statusCode).toBe(401);
  });

  it('locks the till after repeated wrong PINs, even for a right PIN', async () => {
    const dev = await device('RUSTY');
    const person = await staff('RUSTY', 'team');
    const app = await getApp();
    let last = 0;
    for (let i = 0; i < MAX_PIN_FAILURES; i++) {
      last = (await app.inject({ method: 'POST', url: '/v1/auth/pin',
        headers: { 'x-device-token': dev.token }, payload: { pin: '000000' } })).statusCode;
    }
    expect(last).toBe(423);
    const right = await app.inject({ method: 'POST', url: '/v1/auth/pin',
      headers: { 'x-device-token': dev.token }, payload: { pin: person.pin } });
    expect(right.statusCode).toBe(423);
    await expect(signIn(dev, person.pin)).rejects.toThrow();
  });

  it('uses an enrolment code only once', async () => {
    const { createDevice } = await import('../src/admin.js');
    const { code } = await createDevice(owner as never, cfg.DEVICE_TOKEN_PEPPER, 'RUSTY', 'Spare');
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code } })).statusCode).toBe(400);
  });

  it('slows down anyone guessing enrolment codes', async () => {
    const { buildApp } = await import('../src/app.js');
    const strict = await buildApp({ ...cfg, RATE_LIMIT_SCALE: 1 }, pool);
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      codes.push((await strict.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code: 'ABCDEFGH' } })).statusCode);
    }
    await strict.close();
    expect(codes.slice(0, 5).every((s) => s === 400)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it('inventing device tokens does not dodge the limits on enrolling or back-office sign-in', async () => {
    const { buildApp } = await import('../src/app.js');
    const strict = await buildApp({ ...cfg, RATE_LIMIT_SCALE: 1 }, pool);
    const enrol: number[] = [], login: number[] = [];
    for (let i = 0; i < 12; i++) {
      const headers = { 'x-device-token': `made-up-token-${i}-${'x'.repeat(40)}` };
      if (i < 7) enrol.push((await strict.inject({ method: 'POST', url: '/v1/devices/enrol', headers, payload: { code: 'ABCDEFGH' } })).statusCode);
      login.push((await strict.inject({ method: 'POST', url: '/v1/admin/login', headers: { ...headers, 'x-epos-admin': '1' }, payload: { email: 'nobody@example.com', password: 'wrong-password-123' } })).statusCode);
    }
    await strict.close();
    expect(enrol.at(-1)).toBe(429);
    expect(login.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(login.at(-1)).toBe(429);
  });

  it('caps requests per address whatever token is claimed', async () => {
    const { buildApp } = await import('../src/app.js');
    const strict = await buildApp({ ...cfg, RATE_LIMIT_SCALE: 1 }, pool);
    let last = 0;
    for (let i = 0; i < 6002; i++) last = (await strict.inject({ method: 'GET', url: '/v1/menu', headers: { 'x-device-token': `t${i}`.padEnd(45, 'x') } })).statusCode;
    const health = (await strict.inject({ method: 'GET', url: '/health' })).statusCode;
    await strict.close();
    expect(last).toBe(429);
    expect(health).toBe(200);
  });

  it('the back office reads nothing from a caller who is not signed in', async () => {
    const app = await getApp();
    const headers = { 'x-epos-admin': '1', 'content-type': 'application/json' };
    // A huge upload is refused on its headers alone: the body is never parsed.
    const big = await app.inject({ method: 'POST', url: '/v1/admin/import/tevalis', headers, payload: JSON.stringify({ csv: 'x'.repeat(200_000), apply: false }) });
    expect(big.statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/admin/workforce/match', headers, payload: '{}' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/products' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/state' })).statusCode).toBe(200);
  });

  it('background jobs run one at a time, even across two copies of the server', async () => {
    const { everyLocked } = await import('../src/db/pool.js');
    let running = 0, most = 0, runs = 0;
    const job = async () => { running++; most = Math.max(most, running); runs++; await new Promise((r) => setTimeout(r, 150)); running--; };
    const a = everyLocked(pool, 'test job', 3_600_000, job, () => {});
    const b = everyLocked(pool, 'test job', 3_600_000, job, () => {});
    const res = await Promise.all([a.run(), b.run(), a.run()]);
    a.stop(); b.stop();
    expect(most).toBe(1);
    expect(runs).toBe(1);
    expect(res.filter(Boolean)).toHaveLength(1);
    expect(await a.run()).toBe(true);   // the lock was let go
    // A job that throws is logged, not thrown, and lets go of the lock too.
    const bad = everyLocked(pool, 'test job', 3_600_000, async () => { throw new Error('boom'); }, () => {});
    expect(await bad.run()).toBe(false);
    bad.stop();
    expect(await b.run()).toBe(true);
  });

  it('does not leak internals in errors', async () => {
    const rusty = await till('RUSTY');
    const res = await rusty.call('GET', '/v1/orders/not-a-uuid');
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toMatch(/stack|postgres|pg_|select/i);
  });
});

describe('the journal cannot be rewritten', () => {
  it('records every sale step and the API cannot write sale events itself', async () => {
    const rusty = await till('RUSTY');
    await openWith(rusty, [[COKE, 1]]);
    const ctx = { siteId: 3, staffId: rusty.person.id, deviceId: rusty.dev.id };
    await expect(withTx(pool, ctx, (c) => c.query(`select journal_app_event('line.void', '{}')`)))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(
      `insert into journal (event, prev_hash, hash) values ('x', '\\x', '\\x')`))).rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`delete from journal`))).rejects.toMatchObject({ code: '42501' });
  });

  it('blocks edits even by the owner, and detects tampering that bypasses the guard', async () => {
    await expect(owner.query(`update journal set data = '{}' where seq = 1`)).rejects.toThrow(/not allowed/);
    const manager = await till('RUSTY', 'manager');
    expect((await manager.call('GET', '/v1/journal/verify')).json()).toEqual({ intact: true, brokenAt: null });

    // Simulate someone with full database access switching the guard off to change history.
    const c = await owner.connect();
    try {
      await c.query('begin');
      await c.query('alter table journal disable trigger journal_no_update');
      await c.query(`update journal set data = jsonb_set(data, '{total}', '1') where event = 'line.add' and seq = (select min(seq) from journal where event = 'line.add')`);
      await c.query('alter table journal enable trigger journal_no_update');
      await c.query('commit');
    } finally {
      c.release();
    }
    const v = (await manager.call('GET', '/v1/journal/verify')).json();
    expect(v.intact).toBe(false);
    expect(v.brokenAt).not.toBeNull();
  });

  it('locks the till after wrong approval PINs, so a manager PIN cannot be guessed that way', async () => {
    const t = await till('JOLLY');
    const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
    const voidWith = (pin: string) => t.call('POST', `/v1/orders/${o.id}/lines/${cur.lines[0].id}/void`, { reason: 'guess', approverPin: pin });
    const codes: number[] = [];
    for (const pin of ['000001', '000002', '000003', '000004', '000005', '000006']) codes.push((await voidWith(pin)).statusCode);
    expect(codes.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
    expect(codes[5]).toBe(423);
    const sup = await till('JOLLY', 'supervisor');
    expect((await voidWith(sup.person.pin)).statusCode).toBe(423); // even the right PIN waits out the lock
    const j = await owner.query(`select event from journal where data->>'device' = $1 order by seq`, [t.dev.id]);
    expect(j.rows.map((r) => r.event)).toContain('auth.device_locked');
    // Refusals are journaled even though the request itself failed.
    const refusals = await owner.query(`select count(*)::int as n from journal where event = 'approval.refused' and device_id = $1`, [t.dev.id]);
    expect(refusals.rows[0].n).toBe(5);
  });

  it('ends a session on sign-out, and when someone else signs in on that till', async () => {
    const t = await till('JOLLY');
    const as = (session: string) => getApp().then((a) => a.inject({ method: 'GET', url: '/v1/me',
      headers: { 'x-device-token': t.dev.token, authorization: `Bearer ${session}` } }));
    expect((await as(t.session)).statusCode).toBe(200);
    const other = await staff('JOLLY', 'team');
    const second = await signIn(t.dev, other.pin);
    expect((await as(t.session)).statusCode).toBe(401);
    expect((await as(second)).statusCode).toBe(200);
    const a = await getApp();
    await a.inject({ method: 'POST', url: '/v1/auth/logout', headers: { 'x-device-token': t.dev.token, authorization: `Bearer ${second}` } });
    expect((await as(second)).statusCode).toBe(401);
  });
});
