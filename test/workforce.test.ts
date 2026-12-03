// Clocking in and out on the till, and sending it to Workforce.com.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeWorkforce, sendClockEvents, sendDemand } from '../src/integrations/workforce.js';
import { device, fakeDojo, getApp, key, owner, pool, staff } from './helpers.js';

const SITE = 'DARRYS';
const TOKEN = 'wf-token-0123456789abcdefghij';
const clockins: Record<string, unknown>[] = [];
const streams: { id: number; name: string; data_interval: number; default_stat_type: string }[] = [];
const joins: { id: number; data_stream_id: number; data_streamable_id: number; data_streamable_type: string }[] = [];
const statPosts: { datastream_id: number; time: number; stat: number; type: string }[][] = [];
const state = { down: false };
let url = '';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const send = (code: number, j?: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(j === undefined ? '' : JSON.stringify(j)); };
    if (req.headers.authorization !== `bearer ${TOKEN}`) return send(401);
    if (state.down) return send(503);
    if (req.url === '/api/v2/users') return send(200, [{ id: 501, name: 'Jo Bloggs', employee_id: 'E1', active: true }, { id: 502, name: 'Sam Smith', active: true }, { id: 503, name: 'Old Hand', active: false }]);
    if (req.url === '/api/v2/departments') return send(200, [{ id: 71, location_id: 9, name: "D'Arrys Kitchen" }]);
    if (req.url === '/api/v2/locations') return send(200, [{ id: 9, name: "D'Arrys" }, { id: 10, name: 'Rusty Gun' }]);
    if (req.url === '/api/v2/datastreams' && req.method === 'POST') {
      const b = JSON.parse(body);
      let st = streams.find((x) => x.name === b.name); // same name: the same stream back
      if (!st) { st = { id: 300 + streams.length, ...b }; streams.push(st!); }
      return send(200, st);
    }
    if (req.url === '/api/v2/datastreamjoins' && req.method === 'GET') return send(200, joins);
    if (req.url === '/api/v2/datastreamjoins' && req.method === 'POST') { const j = { id: 700 + joins.length, ...JSON.parse(body) }; joins.push(j); return send(200, j); }
    if (req.url?.startsWith('/api/v2/datastreamjoins/') && req.method === 'PUT') {
      const j = joins.find((x) => x.id === Number(req.url!.split('/').pop())); if (!j) return send(404);
      Object.assign(j, JSON.parse(body)); return send(200, j);
    }
    if (req.url === '/api/v2/storestats/for_datastream' && req.method === 'POST') { statPosts.push(JSON.parse(body).stats); return send(200, []); }
    if (req.url === '/api/v2/clockins' && req.method === 'POST') { const b = JSON.parse(body); clockins.push(b); return send(201, { id: 9000 + clockins.length, ...b }); }
    return send(404);
  });
});
const wf = () => makeWorkforce({ baseUrl: url, token: TOKEN, timeoutMs: 3000 });

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await fakeDojo.close(); await pool.end(); await owner.end(); });

async function setup() {
  const dev = await device(SITE);
  const person = await staff(SITE, 'team');
  const a = await getApp();
  const call = (path: string, payload?: object) => a.inject({ method: payload ? 'POST' : 'GET', url: path, headers: { 'x-device-token': dev.token }, ...(payload ? { payload } : {}) });
  return { dev, person, call };
}

describe('clocking on the till', () => {
  it('clocks in, takes a break and clocks out in a sensible order, with the server time', async () => {
    const { person, call } = await setup();
    const who = (await call('/v1/clock/who', { pin: person.pin })).json();
    expect(who).toMatchObject({ state: 'out', actions: ['start'] });
    expect((await call('/v1/clock', { pin: person.pin, kind: 'break_start', idempotencyKey: key() })).statusCode).toBe(409);
    const start = (await call('/v1/clock', { pin: person.pin, kind: 'start', idempotencyKey: key() })).json();
    expect(start).toMatchObject({ kind: 'start', state: 'in' });
    expect((await call('/v1/clock', { pin: person.pin, kind: 'start', idempotencyKey: key() })).json().message).toMatch(/already clocked in/);
    expect((await call('/v1/clock/in')).json().staff.map((s: { name: string }) => s.name)).toContain(`team ${person.pin}`);
    await call('/v1/clock', { pin: person.pin, kind: 'break_start', idempotencyKey: key() });
    expect((await call('/v1/clock/who', { pin: person.pin })).json()).toMatchObject({ state: 'break', actions: ['break_finish', 'finish'] });
    await call('/v1/clock', { pin: person.pin, kind: 'break_finish', idempotencyKey: key() });
    const k = key();
    await call('/v1/clock', { pin: person.pin, kind: 'finish', idempotencyKey: k });
    const again = (await call('/v1/clock', { pin: person.pin, kind: 'finish', idempotencyKey: k })).json();
    expect(again.state).toBe('out'); // same request twice: recorded once
    const n = (await owner.query(`select count(*)::int as n from clock_event where staff_id = $1`, [person.id])).rows[0].n;
    expect(n).toBe(4);
    const j = await owner.query(`select event from journal where data->>'staff' = $1 and event like 'clock.%' order by seq`, [String(person.id)]);
    expect(j.rows.map((r) => r.event)).toEqual(['clock.start', 'clock.break_start', 'clock.break_finish', 'clock.finish']);
  });

  it('counts wrong PINs towards the till lock, and only staff of this site can clock here', async () => {
    const { call } = await setup();
    for (let i = 0; i < 5; i++) await call('/v1/clock/who', { pin: '000999' });
    expect((await call('/v1/clock/who', { pin: '000999' })).statusCode).toBe(423);
    const other = await setup();
    const elsewhere = await staff('RUSTY', 'team');
    expect((await other.call('/v1/clock/who', { pin: elsewhere.pin })).statusCode).toBe(401);
  });

  it('cannot be edited or deleted', async () => {
    const { person, call } = await setup();
    await call('/v1/clock', { pin: person.pin, kind: 'start', idempotencyKey: key() });
    const { withTx } = await import('../src/db/pool.js');
    const siteId = (await owner.query(`select id from site where code = $1`, [SITE])).rows[0].id;
    const ctx = { siteId, staffId: person.id };
    await expect(withTx(pool, ctx, (c) => c.query(`update clock_event set at = now() - interval '3 hours' where staff_id = $1`, [person.id]))).rejects.toThrow();
    await expect(withTx(pool, ctx, (c) => c.query(`delete from clock_event where staff_id = $1`, [person.id]))).rejects.toThrow();
  });
});

describe('sending to Workforce', () => {
  it('sends events for linked staff in order, holds unlinked ones, and retries when Workforce is down', async () => {
    const { person, call } = await setup();
    const linked = await staff(SITE, 'team');
    await owner.query(`update staff set workforce_user_id = 501 where id = $1`, [linked.id]);
    await owner.query(`update site set workforce_team_id = 71 where code = $1`, [SITE]);
    await call('/v1/clock', { pin: linked.pin, kind: 'start', idempotencyKey: key() });
    await call('/v1/clock', { pin: person.pin, kind: 'start', idempotencyKey: key() });
    state.down = true;
    await sendClockEvents(pool, wf());
    expect(clockins.filter((c) => c.user_id === 501)).toHaveLength(0);
    state.down = false;
    await owner.query(`update clock_event set next_at = now()`);
    await sendClockEvents(pool, wf());
    const mine = clockins.filter((c) => c.user_id === 501);
    expect(mine).toEqual([expect.objectContaining({ user_id: 501, type: 'start', department_id: 71, time: expect.any(Number) })]);
    const unl = (await owner.query(`select status, last_error from clock_event where staff_id = $1`, [person.id])).rows[0];
    expect(unl).toMatchObject({ status: 'pending', last_error: 'Not linked to a Workforce user yet' });
    const sentRow = (await owner.query(`select status, workforce_id from clock_event where staff_id = $1`, [linked.id])).rows[0];
    expect(sentRow.status).toBe('sent');
    expect(Number(sentRow.workforce_id)).toBeGreaterThan(9000);
  });

  it('lists Workforce users and teams, ignoring people who have left', async () => {
    expect((await wf().users()).map((u) => u.id)).toEqual([501, 502, 503]);
    expect((await wf().teams())[0]).toEqual({ id: 71, name: "D'Arrys Kitchen", locationId: 9 });
    await expect(makeWorkforce({ baseUrl: url, token: 'wrong-token-0123456789abc' }).users()).rejects.toThrow(/refused the API token/);
  });
});

describe('demand data for scheduling', () => {
  const FISH = 237713; const COKE = 221413;
  it('makes four streams per site on its location, and sends 15-minute sales, covers, plates and glasses', async () => {
    await owner.query(`update site set workforce_location_id = 9 where code = $1`, [SITE]);
    const dev = await device(SITE);
    const person = await staff(SITE, 'team');
    const a = await getApp();
    const session = (await a.inject({ method: 'POST', url: '/v1/auth/pin', headers: { 'x-device-token': dev.token }, payload: { pin: person.pin } })).json().session;
    const call = (url: string, payload?: object) => a.inject({ method: payload ? 'POST' : 'GET', url, headers: { 'x-device-token': dev.token, authorization: `Bearer ${session}` }, ...(payload ? { payload } : {}) });
    const o = (await call('/v1/orders', { orderType: 'table', tableLabel: `W${key().slice(0, 6)}`, covers: 3 })).json();
    await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 2 });
    const withCoke = (await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 3 })).json();
    const voided = withCoke.lines.find((l: { plu: number }) => l.plu === COKE);
    const sup = await staff(SITE, 'supervisor');
    expect((await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).statusCode).toBe(200);
    await call(`/v1/orders/${o.id}/lines/${voided.id}/void`, { reason: 'Wrong drink', approverPin: sup.pin });

    const sent = await sendDemand(pool, wf());
    expect(sent).toBeGreaterThanOrEqual(1);
    const mine = streams.filter((x) => x.name.startsWith("EPOS D'Arrys"));
    expect(mine.map((x) => [x.default_stat_type, x.data_interval])).toEqual([['sales', 900], ['covers', 900], ['plates', 900], ['glasses', 900]]);
    expect(joins.filter((j) => mine.some((m) => m.id === j.data_stream_id)).map((j) => [j.data_streamable_type, j.data_streamable_id])).toEqual(Array(4).fill(['Location', 9]));

    const added = (await owner.query(`select extract(epoch from date_bin('15 minutes', min(added_at), '2000-01-01')) as t from order_line where order_id = $1`, [o.id])).rows[0].t;
    const today = statPosts.find((p) => p.some((x) => x.time === Number(added)))!;
    const at = (type: string) => today.filter((x) => x.time === Number(added) && x.type === type).reduce((n, x) => n + x.stat, 0);
    expect(at('plates')).toBe(2);
    expect(at('glasses')).toBe(1); // the voided three are left out
    expect(at('covers')).toBe(3);
    const items = (await call(`/v1/orders/${o.id}`)).json();
    expect(at('sales')).toBeCloseTo(Math.round((items.items_pence * 100) / 120) / 100, 1); // ex VAT at 20%
    // A whole day of quarter hours for each stream, zeros included, so it replaces what was there.
    expect(today.filter((x) => x.datastream_id === mine[0]!.id).length).toBeGreaterThanOrEqual(92);

    // Nothing changed: nothing sent again. A change: that day goes again.
    const n = statPosts.length;
    await sendDemand(pool, wf());
    expect(statPosts.length).toBe(n);
    await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 });
    await sendDemand(pool, wf());
    expect(statPosts.length).toBe(n + 1);
  });

  it('counts each plate, side and glass as 1, with sides from options and products set by a manager', async () => {
    const OCB = 'OCB'; // a site with nothing else on it today
    const fish = (await owner.query(`select id from product where plu = $1`, [FISH])).rows[0].id;
    const g = (await owner.query(`insert into modifier_group (name, min_choices, max_choices) values ('Fish extras', 0, 2) returning id`)).rows[0].id;
    const chips = (await owner.query(`insert into modifier_option (group_id, name, price_pence, is_side) values ($1, 'Extra chips', 250, true) returning id`, [g])).rows[0].id;
    const sauce = (await owner.query(`insert into modifier_option (group_id, name, price_pence) values ($1, 'Curry sauce', 150) returning id`, [g])).rows[0].id;
    await owner.query(`insert into product_modifier_group (product_id, group_id) values ($1, $2)`, [fish, g]);
    await owner.query(`update product set demand_count = 'none' where plu = $1`, [COKE]);
    try {
      const dev = await device(OCB);
      const person = await staff(OCB, 'team');
      const a = await getApp();
      const session = (await a.inject({ method: 'POST', url: '/v1/auth/pin', headers: { 'x-device-token': dev.token }, payload: { pin: person.pin } })).json().session;
      const call = (url: string, payload?: object) => a.inject({ method: 'POST', url, headers: { 'x-device-token': dev.token, authorization: `Bearer ${session}` }, payload });
      const o = (await call('/v1/orders', { orderType: 'bar' })).json();
      await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 2, modifierIds: [chips, sauce] });
      await call(`/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 2 });
      const day = (await owner.query(`select to_char(added_at at time zone 'Europe/London', 'YYYY-MM-DD') as d, date_bin('15 minutes', added_at, '2000-01-01') as t from order_line where order_id = $1 limit 1`, [o.id])).rows[0];
      const mine = (await owner.query(`select plates, glasses from workforce_demand((select id from site where code = $1), $2::date) where at = $3`, [OCB, day.d, day.t])).rows[0];
      expect(Number(mine.plates)).toBe(4); // 2 fish + 2 extra chips; the sauce is not a side
      expect(Number(mine.glasses)).toBe(0); // Coke set to not counted
    } finally {
      await owner.query(`update product set demand_count = 'auto' where plu = $1`, [COKE]);
    }
  });

  it('sends history when asked, a fortnight at a time, and moves the streams if the location changes', async () => {
    await owner.query(`insert into workforce_demand_day (site_id, day) select id, d::date from site, generate_series(current_date - 30, current_date - 2, interval '1 day') d where code = $1 on conflict (site_id, day) do update set hash = null`, [SITE]);
    const before = statPosts.length;
    await sendDemand(pool, wf());
    expect(statPosts.length - before).toBe(14);
    await owner.query(`update site set workforce_location_id = 10 where code = $1`, [SITE]);
    await sendDemand(pool, wf());
    const mine = streams.filter((x) => x.name.startsWith("EPOS D'Arrys")).map((x) => x.id);
    expect(joins.filter((j) => mine.includes(j.data_stream_id)).map((j) => j.data_streamable_id)).toEqual([10, 10, 10, 10]);
    expect(streams.filter((x) => x.name.startsWith("EPOS D'Arrys"))).toHaveLength(4);
  });
});

