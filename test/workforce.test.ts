// Clocking in and out on the till, and sending it to Workforce.com.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeWorkforce, sendClockEvents } from '../src/integrations/workforce.js';
import { device, fakeDojo, getApp, key, owner, pool, staff } from './helpers.js';

const SITE = 'DARRYS';
const TOKEN = 'wf-token-0123456789abcdefghij';
const clockins: Record<string, unknown>[] = [];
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
