// Kitchen screens: what they show, and that they can do nothing but mark food done.
import { afterAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { getApp, key, owner, pool, screen, staff, till } from './helpers.js';

const COKE = 221413;
const FISH = 237713;
const PEAS = 395113;
const BROWNIE = 234513;

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

type Till = Awaited<ReturnType<typeof till>>;
async function sentTable(t: Till, items: [number, number][]) {
  const label = `K${key().slice(0, 6)}`;
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: label })).json();
  for (const [plu, qty] of items) await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty });
  return { ...(await t.call('POST', `/v1/orders/${o.id}/send`)).json(), label };
}

describe('kitchen screen', () => {
  it('shows called food as tickets with running totals, and held courses as coming up', async () => {
    const t = await till('FOREST');
    const k = await screen('FOREST', 'kitchen');
    const a = await sentTable(t, [[COKE, 2], [FISH, 2], [PEAS, 1], [BROWNIE, 1]]);
    const b = await sentTable(t, [[FISH, 1]]);
    const feed = (await k.call('GET', '/v1/kitchen')).json();

    const ta = feed.tickets.find((x: { orderId: string }) => x.orderId === a.id);
    expect(ta.table).toBe(a.label); // non-numeric labels are shown as typed
    expect(ta.courses.map((c: { course: string }) => c.course)).toEqual(['large', 'dessert']); // no drinks
    expect(ta.courses[1].calledAt).toBeNull(); // dessert held
    expect(feed.cookNow).toContainEqual({ name: 'Tempura Fish & Chips', qty: 3 });
    expect(feed.comingUp).toContainEqual({ name: 'Chocolate Fudge Brownie', qty: 1 });
    expect(feed.tickets.some((x: { orderId: string }) => x.orderId === b.id)).toBe(true);

    const bar = (await (await screen('FOREST', 'bar')).call('GET', '/v1/kitchen')).json();
    expect(bar.cookNow).toContainEqual({ name: 'Icon Coca Cola', qty: 2 });
    expect(bar.cookNow.some((x: { name: string }) => x.name.includes('Fish'))).toBe(false);
  });

  it('clears a course when bumped, and shows the next once called', async () => {
    const t = await till('FOREST');
    const k = await screen('FOREST');
    const o = await sentTable(t, [[FISH, 1], [BROWNIE, 1]]);
    expect((await k.call('POST', '/v1/kitchen/bump', { orderId: o.id, course: 'large' })).json().done).toBe(1);
    let feed = (await k.call('GET', '/v1/kitchen')).json();
    expect(feed.tickets.some((x: { orderId: string }) => x.orderId === o.id)).toBe(false); // only dessert held
    expect((await k.call('POST', '/v1/kitchen/bump', { orderId: o.id, course: 'dessert' })).statusCode).toBe(409);

    await t.call('POST', `/v1/orders/${o.id}/away`, {});
    feed = (await k.call('GET', '/v1/kitchen')).json();
    const ticket = feed.tickets.find((x: { orderId: string }) => x.orderId === o.id);
    expect(ticket.courses.map((c: { course: string }) => c.course)).toEqual(['dessert']);
  });

  it('shows a void made after sending, struck through and out of the totals', async () => {
    const t = await till('FOREST', 'manager');
    const k = await screen('FOREST');
    const o = await sentTable(t, [[FISH, 2], [PEAS, 1]]);
    const peas = o.lines.find((l: { plu: number }) => l.plu === PEAS);
    await t.call('POST', `/v1/orders/${o.id}/lines/${peas.id}/void`, { reason: 'Guest changed mind' });
    const feed = (await k.call('GET', '/v1/kitchen')).json();
    const items = feed.tickets.find((x: { orderId: string }) => x.orderId === o.id).courses[0].items;
    expect(items.find((i: { name: string }) => i.name === 'Mushy Peas').voided).toBe(true);
    expect(items.filter((i: { voided: boolean }) => !i.voided)).toHaveLength(1);
  });

  it('cannot sign anyone in, take orders or see another site', async () => {
    const k = await screen('FOREST');
    const person = await staff('FOREST', 'manager');
    expect((await k.call('POST', '/v1/auth/pin', { pin: person.pin })).statusCode).toBe(403);
    expect((await k.call('POST', '/v1/orders', { orderType: 'bar' })).statusCode).toBe(403);
    expect((await k.call('GET', '/v1/menu')).statusCode).toBe(403);

    const other = await till('BWAY');
    const o = await sentTable(other, [[FISH, 1]]);
    const feed = (await k.call('GET', '/v1/kitchen')).json();
    expect(feed.tickets.some((x: { orderId: string }) => x.orderId === o.id)).toBe(false);
    expect((await k.call('POST', '/v1/kitchen/bump', { orderId: o.id, course: 'large' })).statusCode).toBe(409);
  });

  it('a till cannot use the kitchen feed', async () => {
    const t = await till('FOREST');
    expect((await t.call('GET', '/v1/kitchen')).statusCode).toBe(403);
  });

  it('marking done cannot be undone or carry any other change with it', async () => {
    const t = await till('FOREST');
    const k = await screen('FOREST');
    const o = await sentTable(t, [[FISH, 1], [BROWNIE, 1]]);
    const fish = o.lines.find((l: { plu: number }) => l.plu === FISH).id;
    const brownie = o.lines.find((l: { plu: number }) => l.plu === BROWNIE).id;
    const kctx = { siteId: 5, deviceId: k.id }; // FOREST
    await expect(withTx(pool, kctx, (c) => c.query(`update order_line set done_at = now(), qty = 9 where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, kctx, (c) => c.query(`update order_line set done_at = now(), note = 'x' where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, kctx, (c) => c.query(`update order_line set done_at = now() where id = $1`, [brownie])))
      .rejects.toMatchObject({ code: '23514' }); // held course, not called
    await k.call('POST', '/v1/kitchen/bump', { orderId: o.id, course: 'large' });
    await expect(withTx(pool, kctx, (c) => c.query(`update order_line set done_at = null where id = $1`, [fish])))
      .rejects.toMatchObject({ code: '42501' });
  });
});
