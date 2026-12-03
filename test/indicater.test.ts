// IndiCater: sales sent for every closed bill (once, even after failures), and allergens back by PLU.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendQueuedSales, splitSale, syncAllergens } from '../src/integrations/indicater.js';
import { startFakeIndiCater } from './fake-indicater.js';
import { fakeDojo, key, owner, payByCard, pool, till } from './helpers.js';

const COKE = 221413;  // £3.95, 20%
const FISH = 237713;  // £19.50, 20%
const SITE = 'BWAY';
let ic: Awaited<ReturnType<typeof startFakeIndiCater>>;
type Till = Awaited<ReturnType<typeof till>>;

beforeAll(async () => {
  ic = await startFakeIndiCater();
  await owner.query(`update site set indicater_outlet_id = 7 where code = $1`, [SITE]);
});
afterAll(async () => { await ic.close(); await fakeDojo.close(); await pool.end(); await owner.end(); });

async function bill(t: Till, items: [number, number][], pay: 'cash' | 'card' | 'split') {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
  let cur = o;
  for (const [plu, qty] of items) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty })).json();
  if (pay === 'card') await payByCard(t, o.id, cur.due_pence);
  else if (pay === 'split') {
    await payByCard(t, o.id, 1000);
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: cur.due_pence - 1000, tenderedPence: cur.due_pence - 1000 });
  } else await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: cur.due_pence, tenderedPence: cur.due_pence });
  await t.call('POST', `/v1/orders/${o.id}/close`);
  return o.id as string;
}
const box = async (id: string) => (await owner.query(`select * from indicater_outbox where order_id = $1`, [id])).rows[0];
const salesFor = (order: string) => [...ic.sales.values()].filter((s) => s.lines.some((l) => l.TransactionReference === order));

describe('IndiCater sales', () => {
  it('corrects a sent bill in IndiCater when it is reopened and closed again', async () => {
    const t = await till(SITE, 'manager');
    const id = await bill(t, [[FISH, 1]], 'cash');
    await sendQueuedSales(pool, ic.client);
    expect((await t.call('POST', `/v1/orders/${id}/reopen`, { reason: 'Forgot the drink' })).json().status).toBe('open');
    expect((await box(id)).status).toBe('held');
    await sendQueuedSales(pool, ic.client);
    expect(salesFor(id)[0]!.lines).toHaveLength(1); // nothing changes while it is open
    const o = (await t.call('POST', `/v1/orders/${id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
    const left = o.due_pence - o.paid_pence;
    await t.call('POST', `/v1/orders/${id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: left, tenderedPence: left });
    await t.call('POST', `/v1/orders/${id}/close`);
    expect(await box(id)).toMatchObject({ status: 'pending', resync: true });
    await sendQueuedSales(pool, ic.client);
    expect(await box(id)).toMatchObject({ status: 'sent', resync: false });
    const s = salesFor(id);
    expect(s).toHaveLength(1); // the same sale, lines replaced
    expect(s[0]!.lines.map((l) => l.DishReference).sort()).toEqual([String(COKE), String(FISH)].sort());
  });

  it('lowers the money in IndiCater after a refund, keeping the quantities', async () => {
    const t = await till(SITE, 'manager');
    const id = await bill(t, [[COKE, 2]], 'cash');
    await sendQueuedSales(pool, ic.client);
    const pay = (await t.call('GET', `/v1/orders/${id}`)).json().payments[0];
    await t.call('POST', `/v1/orders/${id}/refunds`, { idempotencyKey: key(), paymentId: pay.id, amountPence: pay.amount_pence / 2, reason: 'One was flat' });
    expect((await box(id)).resync).toBe(true);
    await sendQueuedSales(pool, ic.client);
    const line = salesFor(id)[0]!.lines[0]!;
    expect(line.Quantity).toBe(2);
    expect(Math.round(((line.TotalNet as number) + (line.TotalVat as number)) * 100)).toBe(pay.amount_pence / 2);
  });

  it('sends again if the bill changes while it is being sent', async () => {
    const t = await till(SITE, 'manager');
    const id = await bill(t, [[COKE, 1]], 'cash');
    // A refund (or reopen) lands while the lines are on their way.
    const racing = { ...ic.client, addLines: async (...a: Parameters<typeof ic.client.addLines>) => {
      await ic.client.addLines(...a);
      await owner.query(`update indicater_outbox set version = version + 1, resync = true where order_id = $1`, [id]);
    } };
    await sendQueuedSales(pool, racing);
    expect((await box(id)).status).toBe('pending'); // not marked sent: it goes again
    await sendQueuedSales(pool, ic.client);
    expect(await box(id)).toMatchObject({ status: 'sent', resync: false });
    expect(salesFor(id)[0]!.lines).toHaveLength(1);
  });

  it('queues every closed bill and sends it once, with the PLU on each line', async () => {
    const t = await till(SITE);
    const id = await bill(t, [[FISH, 1], [COKE, 2]], 'cash');
    expect((await box(id)).status).toBe('pending');
    await sendQueuedSales(pool, ic.client);
    expect((await box(id)).status).toBe('sent');
    const s = salesFor(id);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ kind: 'CashSale', outlet: 7 });
    const fish = s[0]!.lines.find((l) => l.DishReference === String(FISH))!;
    expect(fish).toMatchObject({ DishName: 'Tempura Fish & Chips', Quantity: 1, TotalNet: 15.79, TotalVat: 3.16, TransactionReference: id }); // £18.95 at the Broadway
    await sendQueuedSales(pool, ic.client);
    expect(salesFor(id)).toHaveLength(1);
  });

  it('sends card bills as cashless, and splits mixed bills by money with the items going to the bigger part', async () => {
    const t = await till(SITE);
    const card = await bill(t, [[COKE, 1]], 'card');
    const split = await bill(t, [[FISH, 1]], 'split');
    await sendQueuedSales(pool, ic.client);
    expect(salesFor(card).map((s) => s.kind)).toEqual(['CashlessSale']);
    const parts = salesFor(split);
    expect(parts.map((s) => s.kind).sort()).toEqual(['CashSale', 'CashlessSale']);
    const cash = parts.find((s) => s.kind === 'CashSale')!.lines[0]!;
    const cardPart = parts.find((s) => s.kind === 'CashlessSale')!.lines[0]!;
    expect(Math.round(((cash.TotalNet as number) + (cash.TotalVat as number) + (cardPart.TotalNet as number) + (cardPart.TotalVat as number)) * 100)).toBe(1895);
    expect([cash.Quantity, cardPart.Quantity].sort()).toEqual([0, 1]);
    expect(cardPart.Quantity).toBe(1); // £10.00 on card beat £9.50 cash
  });

  it('never sends a line twice when IndiCater loses its reply, and waits while IndiCater is down', async () => {
    const t = await till(SITE);
    const id = await bill(t, [[COKE, 3]], 'cash');
    ic.state.failNextLines = true;
    await sendQueuedSales(pool, ic.client);
    expect((await box(id))).toMatchObject({ status: 'pending', attempts: 1 });
    await owner.query(`update indicater_outbox set next_at = now() where order_id = $1`, [id]);
    await sendQueuedSales(pool, ic.client);
    const s = salesFor(id);
    expect(s).toHaveLength(1);
    expect(s[0]!.lines).toHaveLength(1);
    const later = await bill(t, [[COKE, 1]], 'cash');
    ic.state.down = true;
    await sendQueuedSales(pool, ic.client);
    expect((await box(later)).last_error).toMatch(/failed \(503\)/);
    ic.state.down = false;
  });

  it('holds bills from sites not linked to an outlet', async () => {
    const t = await till('WELLY');
    const id = await bill(t, [[COKE, 1]], 'cash');
    await sendQueuedSales(pool, ic.client);
    expect(await box(id)).toMatchObject({ status: 'pending', attempts: 0, last_error: 'Site not linked to an IndiCater outlet' });
  });

  it('splits money to the penny', () => {
    const parts = splitSale({ order: 'o', site: 1, outlet: 1, closed_at: '', cash_pence: 333, card_pence: 667,
      lines: [{ id: 'a', plu: 1, name: 'A', qty: 1, vat_rate_bp: 2000, gross_pence: 1000 }] });
    const sum = (ls: { TotalNet: number; TotalVat: number }[]) => Math.round(ls.reduce((s, l) => s + l.TotalNet + l.TotalVat, 0) * 100);
    expect(sum(parts.cash) + sum(parts.card)).toBe(1000);
  });
});

describe('IndiCater allergens', () => {
  it('reads allergens by PLU and shows them on the till menu', async () => {
    expect(await syncAllergens(pool, ic.client, true)).toBe(2);
    const t = await till(SITE);
    const m = (await t.call('GET', '/v1/menu')).json();
    const fish = m.items.find((i: { plu: number }) => i.plu === FISH);
    expect(fish.allergens).toEqual({ contains: ['Fish', 'Gluten'], may_contain: ['Mustard'], missing: [], free_from: [], vegetarian: false, vegan: false });
    expect(m.items.find((i: { plu: number }) => i.plu === 395113).allergens.free_from).toEqual(['Fish']);
    expect(m.items.find((i: { plu: number }) => i.plu === COKE).allergens).toBeNull();
  });

  it('refuses a wrong password clearly', async () => {
    const { makeIndiCater } = await import('../src/integrations/indicater.js');
    const bad = makeIndiCater({ baseUrl: ic.url, username: 'epos-user', password: 'nope', companyId: 42 });
    await expect(bad.outlets()).rejects.toThrow(/refused the username or password/);
  });
});
