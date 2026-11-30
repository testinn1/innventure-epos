// The table plan on the till, moving bills, covers, and till layouts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeDojo, key, owner, pool, till } from './helpers.js';

const COKE = 221413;
const SITE = 'OCB';

afterAll(async () => { await fakeDojo.close(); await pool.end(); await owner.end(); });

beforeAll(async () => {
  const site = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
  const area = (await owner.query(`insert into floor_area (site_id, name) values ($1, 'Bar') returning id`, [site])).rows[0].id;
  for (const [label, x] of [['T1', 0], ['T2', 10], ['T3', 20]] as const) {
    await owner.query(`insert into dining_table (site_id, area_id, label, seats, x, y) values ($1, $2, $3, 4, $4, 0)`, [site, area, label, x]);
  }
});

describe('table plan', () => {
  it('shows each table with its open bill', async () => {
    const t = await till(SITE);
    const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 't1', covers: 3 })).json();
    expect(o.covers).toBe(3);
    await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 2 });
    const plan = (await t.call('GET', '/v1/tables')).json();
    expect(plan.areas.map((a: { name: string }) => a.name)).toEqual(['Bar']);
    const t1 = plan.tables.find((x: { label: string }) => x.label === 'T1');
    expect(t1).toMatchObject({ order_id: o.id, covers: 3, left_pence: 869, unsent: 1 });
    expect(plan.tables.find((x: { label: string }) => x.label === 'T2').order_id).toBeNull();
  });

  it('moves a bill to a free table only, and journals it', async () => {
    const t = await till(SITE);
    const a = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'T2' })).json();
    const b = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'T3' })).json();
    expect((await t.call('POST', `/v1/orders/${a.id}/move`, { tableLabel: 'T3' })).statusCode).toBe(409);
    const moved = (await t.call('POST', `/v1/orders/${b.id}/move`, { tableLabel: 'Window' })).json();
    expect(moved.table_label).toBe('Window');
    const plan = (await t.call('GET', '/v1/tables')).json();
    expect(plan.loose.map((x: { label: string }) => x.label)).toContain('Window');
    const j = await owner.query(`select data from journal where event = 'order.moved' and data->>'order' = $1`, [b.id]);
    expect(j.rows[0].data).toMatchObject({ from: 'T3', to: 'Window' });
    const bar = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    expect((await t.call('POST', `/v1/orders/${bar.id}/move`, { tableLabel: 'T3' })).statusCode).toBe(409);
    const cov = (await t.call('POST', `/v1/orders/${a.id}/covers`, { covers: 5 })).json();
    expect(cov.covers).toBe(5);
  });

  it('tills cannot change the plan', async () => {
    const t = await till(SITE);
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
    await expect(withTx(pool, { siteId, staffId: t.person.id, deviceId: t.dev.id }, (c) =>
      c.query(`update dining_table set seats = 20 where label = 'T1'`))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('till layout', () => {
  it('sends the site layout with the menu, leaving out products the site does not sell', async () => {
    const lay = (await owner.query(`insert into till_layout (name, cols, rows) values ('OCB test', 4, 3) returning id`)).rows[0].id;
    const page = (await owner.query(`insert into till_layout_page (layout_id, name, colour) values ($1, 'Drinks', '#336699') returning id`, [lay])).rows[0].id;
    await owner.query(`insert into till_layout_button (page_id, pos, plu, label) values ($1, 0, $2, 'Coke'), ($1, 5, 999999, null)`, [page, COKE]);
    await owner.query(`update site set till_layout_id = $1 where code = $2`, [lay, SITE]);
    const t = await till(SITE);
    const m = (await t.call('GET', '/v1/menu')).json();
    expect(m.layout).toMatchObject({ cols: 4, rows: 3 });
    expect(m.layout.pages[0].buttons).toEqual([{ pos: 0, plu: COKE, label: 'Coke', colour: null }]);
    await owner.query(`update site set till_layout_id = null where code = $1`, [SITE]);
    expect((await t.call('GET', '/v1/menu')).json().layout).toBeNull();
  });
});
