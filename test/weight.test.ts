// Selling by weight at the Cheesemonger: Avery Berkel scale labels, typed weights, barcodes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readBarcode } from '../src/lib/barcode.js';
import { fakeDojo, key, owner, pool, till } from './helpers.js';

const SITE = 'CHEESE';
type Till = Awaited<ReturnType<typeof till>>;

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

beforeAll(async () => {
  const site = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
  // From the real Tevalis export: loose cheeses priced per kg, a boxed one with its own barcode.
  for (const [plu, name, pence, weighed, barcode] of [
    [52920, 'Baron Bigod', 4900, true, null],
    [53310, 'Pevensey Blue', 5000, true, null],
    [52960, 'Baron Bigod Boxed 250GM', 1440, false, '2052960000017'],
  ] as const) {
    const id = (await owner.query(
      `insert into product (plu, name, vat_code_id, default_course, master_price_pence, station, sold_by_weight, barcode)
       values ($1, $2, 2, 'none', $3, 'none', $4, $5) returning id`, [plu, name, pence, weighed, barcode])).rows[0].id;
    await owner.query(`insert into site_product (site_id, product_id, available) values ($1, $2, true)`, [site, id]);
  }
});

async function sale(t: Till) { return (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json(); }
const scan = (t: Till, id: string, code: string) => t.call('POST', `/v1/orders/${id}/scan`, { idempotencyKey: key(), code });

describe('scale labels', () => {
  it('reads the Avery Berkel label barcodes from the shop', () => {
    expect(readBarcode('2052920001160')).toEqual({ kind: 'weighed', plu: 52920, grams: 116, code: '2052920001160' });
    expect(readBarcode('2053310001166')).toEqual({ kind: 'weighed', plu: 53310, grams: 116, code: '2053310001166' });
    expect(readBarcode('2052920001161')).toEqual({ error: expect.stringMatching(/Scan it again/) });
    expect(readBarcode('5012345678900')).toEqual({ kind: 'item', code: '5012345678900' });
  });

  it('prices a scanned label from the till price per kg, not the label', async () => {
    const t = await till(SITE);
    const o = await sale(t);
    const r = (await scan(t, o.id, '2052920001160')).json();
    expect(r.scanned).toEqual({ name: 'Baron Bigod', grams: 116, duplicate: false });
    expect(r.lines[0]).toMatchObject({ plu: 52920, weight_g: 116, weight_source: 'scale', price_per_kg_pence: 4900, unit_price_pence: 568, line_total_pence: 568 });
    const again = (await scan(t, o.id, '2052920001160')).json();
    expect(again.scanned.duplicate).toBe(true);
    const p = (await scan(t, o.id, '2053310001166')).json();
    expect(p.lines.at(-1)).toMatchObject({ weight_g: 116, line_total_pence: 580 });
  });

  it('scans a packaged item by its own barcode, even one starting 20', async () => {
    const t = await till(SITE);
    const o = await sale(t);
    const r = (await scan(t, o.id, '2052960000017')).json();
    expect(r.lines[0]).toMatchObject({ plu: 52960, weight_g: null, line_total_pence: 1440 });
    expect((await scan(t, o.id, '5012345678900')).json().error).toBe('not_found');
  });

  it('needs a weight for weighed items, and records a typed one', async () => {
    const t = await till(SITE);
    const o = await sale(t);
    expect((await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: 52920, qty: 1 })).statusCode).toBe(409);
    const r = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: 52920, qty: 1, weightG: 250 })).json();
    expect(r.lines[0]).toMatchObject({ weight_g: 250, weight_source: 'typed', line_total_pence: 1225 });
    expect((await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: 52960, qty: 1, weightG: 250 })).statusCode).toBe(409);
    const j = await owner.query(`select data from journal where event = 'line.add' and data->>'order' = $1`, [o.id]);
    expect(j.rows[0].data).toMatchObject({ grams: 250, weight_from: 'typed', per_kg: 4900, total: 1225 });
  });

  it('cannot change a weight once added, and counts typed weights on the X read', async () => {
    const mgr = await till(SITE, 'manager');
    const o = await sale(mgr);
    const r = (await mgr.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: 53310, qty: 1, weightG: 100 })).json();
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
    await expect(withTx(pool, { siteId, staffId: mgr.person.id, deviceId: mgr.dev.id }, (c) =>
      c.query(`update order_line set weight_g = 10 where id = $1`, [r.lines[0].id]))).rejects.toThrow();
    await mgr.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: r.due_pence, tenderedPence: r.due_pence });
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x.weighed.typed).toBeGreaterThanOrEqual(1);
    expect(x.weighed.grams).toBeGreaterThanOrEqual(100);
  });
});
