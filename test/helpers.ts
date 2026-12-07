import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { createDevice, createStaff } from '../src/admin.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { startFakeDojo } from './fake-dojo.js';
import { ADMIN_URL, FILE_DB, OWNER_URL, TEMPLATE_DB, testEnv } from './env.js';

// This file's own copy of the test database.
const adminClient = new pg.Client({ connectionString: ADMIN_URL });
await adminClient.connect();
await adminClient.query(`create database ${FILE_DB} template ${TEMPLATE_DB}`);
await adminClient.end();

export const cfg = loadConfig(testEnv as unknown as NodeJS.ProcessEnv);
export const pool = createPool(cfg.DATABASE_URL);
export const owner = new pg.Pool({ connectionString: OWNER_URL, max: 2 });

export const fakeDojo = await startFakeDojo();

let app: FastifyInstance;
let extraDeps: Parameters<typeof buildApp>[2] = {};
/** Extra fakes for this test file's app (call before the first getApp). */
export function useDeps(d: Parameters<typeof buildApp>[2]) { extraDeps = d ?? {}; }
export async function getApp() {
  app ??= await buildApp(cfg, pool, { dojo: fakeDojo.dojo, ...extraDeps });
  return app;
}

let pinSeq = 100000 + Math.floor(Math.random() * 800000);
export async function staff(site: string, role: string, name = `${role} ${pinSeq}`) {
  const pin = String(pinSeq++);
  const r = await createStaff(owner as unknown as pg.ClientBase, cfg.PIN_PEPPER, name, site, role, pin);
  return { id: r.staffId, pin };
}

export async function device(site: string) {
  const a = await getApp();
  const { code, deviceId } = await createDevice(owner as unknown as pg.ClientBase, cfg.DEVICE_TOKEN_PEPPER, site, `Till ${randomUUID().slice(0, 4)}`);
  const res = await a.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code } });
  if (res.statusCode !== 200) throw new Error(`enrol failed: ${res.body}`);
  return { id: deviceId, token: res.json().deviceToken as string };
}

export async function signIn(dev: { token: string }, pin: string) {
  const a = await getApp();
  const res = await a.inject({ method: 'POST', url: '/v1/auth/pin', headers: { 'x-device-token': dev.token }, payload: { pin } });
  if (res.statusCode !== 200) throw new Error(`sign in failed: ${res.body}`);
  return res.json().session as string;
}

/** A till: a device with someone signed in, plus a helper to call the API as them. */
export async function till(site: string, role = 'team') {
  const dev = await device(site);
  const person = await staff(site, role);
  const session = await signIn(dev, person.pin);
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const a = await getApp();
    return a.inject({
      method, url, ...(payload ? { payload } : {}),
      headers: { 'x-device-token': dev.token, authorization: `Bearer ${session}` },
    });
  };
  return { dev, person, session, call };
}

/** A kitchen (or bar) screen at a site, with a helper to call the API as it. */
export async function screen(site: string, station: 'kitchen' | 'bar' = 'kitchen') {
  const a = await getApp();
  const { code, deviceId } = await createDevice(owner as unknown as pg.ClientBase, cfg.DEVICE_TOKEN_PEPPER, site, `Pass ${randomUUID().slice(0, 4)}`, station);
  const res = await a.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code } });
  const token = res.json().deviceToken as string;
  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    a.inject({ method, url, ...(payload ? { payload } : {}), headers: { 'x-device-token': token } });
  return { id: deviceId, token, call };
}

export async function hubDevice(site: string) {
  const a = await getApp();
  const { code, deviceId } = await createDevice(owner as unknown as pg.ClientBase, cfg.DEVICE_TOKEN_PEPPER, site, `Hub ${randomUUID().slice(0, 4)}`, null, true);
  const token = (await a.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code } })).json().deviceToken as string;
  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    a.inject({ method, url, ...(payload ? { payload } : {}), headers: { 'x-device-token': token } });
  return { id: deviceId, token, call };
}

export const key = () => randomUUID();

/** Links a Dojo card machine to a till (as a manager would in the back office). */
export async function linkCardMachine(deviceId: string, terminalId = 'tm_rusty_bar_1') {
  await owner.query(`update device set dojo_terminal_id = $2 where id = $1`, [deviceId, terminalId]);
}

type Caller = Awaited<ReturnType<typeof till>>;
/** Takes a card payment through the (fake) card machine, polling until it finishes. */
export async function payByCard(t: Caller, orderId: string, amountPence: number) {
  await linkCardMachine(t.dev.id, (await owner.query(`select dojo_terminal_id from device where id = $1`, [t.dev.id])).rows[0]?.dojo_terminal_id ?? 'tm_rusty_bar_1');
  const start = await t.call('POST', `/v1/orders/${orderId}/card`, { amountPence });
  if (start.statusCode !== 200) throw new Error(`card start failed: ${start.body}`);
  let r = start.json();
  for (let i = 0; i < 5 && ['started', 'signature'].includes(r.attempt.status); i++) {
    r = (await t.call('GET', `/v1/card/${r.attempt.id}`)).json();
  }
  return r as { attempt: { id: string; status: string; detail: string | null }; order?: { paid_pence: number; payments: { provider_ref: string }[] } };
}

/** A signed-in Home Office manager: the cookie to send with back-office calls. */
export async function adminCookie(role: 'admin' | 'editor' = 'admin') {
  const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  const u = (await owner.query<{ id: string }>(
    `insert into admin_user (email, display_name, role, password_hash) values ($1, 'Test Manager', $2, 'x') returning id`,
    [`m${token.slice(0, 10)}@test.example`, role])).rows[0]!;
  await owner.query(
    `insert into admin_session (admin_id, token_hash, expires_at, idle_until) values ($1, digest($2, 'sha256'), now() + interval '1 hour', now() + interval '30 minutes')`,
    [u.id, token]);
  return `epos_admin=${token}`;
}
