// Offline mode, phase 1: a site server runs a site's tills on its own database, with the
// products, prices, staff and devices copied from the cloud.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice } from '../src/admin.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { loadSiteKeys, pullMaster } from '../src/sync/site.js';
import { ADMIN_URL, FILE_DB, testEnv } from './env.js';
import { cfg, device, fakeDojo, getApp, owner, pool, staff } from './helpers.js';

const COKE = 221413;
const SITE_DB = `${FILE_DB}_site`;
const host = process.env.TEST_PG_HOST ?? '/tmp';
const SITE_OWNER = `postgres://postgres@localhost:5432/${SITE_DB}?host=${host}`;
const SITE_APP = `postgres://epos_app:test@localhost:5432/${SITE_DB}?host=${host}`;
const quiet = { info: () => {}, warn: () => {} };

let cloud: FastifyInstance;
let site: FastifyInstance;
let sitePool: pg.Pool;
let siteCfg: Config;
let hubToken: string;

async function enrolHub(code: string) {
  const { code: enrol } = await createDevice(owner as unknown as pg.ClientBase, cfg.DEVICE_TOKEN_PEPPER, code, `Site server ${randomUUID().slice(0, 4)}`, null, true);
  const res = await (await getApp()).inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code: enrol } });
  return res.json().deviceToken as string;
}

beforeAll(async () => {
  cloud = await getApp();
  const url = await cloud.listen({ port: 0, host: '127.0.0.1' });
  hubToken = await enrolHub('RUSTY');
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${SITE_DB}`);
  await admin.end();
  await migrate(SITE_OWNER);
  const { SESSION_SIGNING_KEY: _s, PIN_PEPPER: _p, DEVICE_TOKEN_PEPPER: _d, ...env } = testEnv;
  siteCfg = loadConfig({
    ...env, EPOS_MODE: 'site', SITE_CODE: 'RUSTY', CLOUD_URL: url, CLOUD_DEVICE_TOKEN: hubToken,
    DATABASE_URL: SITE_APP, DATABASE_OWNER_URL: SITE_OWNER, MASTER_SYNC_SECONDS: '0',
  } as unknown as NodeJS.ProcessEnv);
  sitePool = createPool(siteCfg.DATABASE_URL);
  site = await buildApp(siteCfg, sitePool, { dojo: null });
}, 30_000);

afterAll(async () => {
  await site?.close(); await sitePool?.end();
  await cloud.close(); await fakeDojo.close(); await pool.end(); await owner.end();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${SITE_DB} with (force)`);
  await admin.end();
});

const onSite = (token: string, method: 'GET' | 'POST', url: string, payload?: object, session?: string) =>
  site.inject({ method, url, payload, headers: { 'x-device-token': token, ...(session ? { authorization: `Bearer ${session}` } : {}) } });

describe('site server', () => {
  it('cannot sign anyone in until it has its data from the cloud', async () => {
    expect(await loadSiteKeys(siteCfg)).toBe(false);
    const t = await device('RUSTY');
    expect((await onSite(t.token, 'GET', '/v1/menu')).statusCode).toBe(503);
  });

  it('copies the site\'s menu, staff and tills, and they work on the site server', async () => {
    const person = await staff('RUSTY', 'team');
    const t = await device('RUSTY');
    expect(await pullMaster(siteCfg, quiet)).toBe('updated');
    expect(await pullMaster(siteCfg, quiet)).toBe('unchanged');

    const login = await onSite(t.token, 'POST', '/v1/auth/pin', { pin: person.pin });
    expect(login.statusCode).toBe(200);
    const session = login.json().session;
    const menu = await onSite(t.token, 'GET', '/v1/menu', undefined, session);
    expect(menu.statusCode).toBe(200);
    const coke = menu.json().items.find((i: { plu: number }) => i.plu === COKE);
    expect(coke).toBeTruthy();
    const o = (await onSite(t.token, 'POST', '/v1/orders', { orderType: 'bar' }, session)).json();
    const bill = (await onSite(t.token, 'POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: randomUUID(), plu: COKE, qty: 2 }, session)).json();
    expect(bill.due_pence).toBe(coke.price_pence * 2);
    const paid = await onSite(t.token, 'POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: randomUUID(), tender: 'cash', amountPence: bill.due_pence, tenderedPence: bill.due_pence }, session);
    expect(paid.statusCode).toBe(200);

    // The sale is on the site server, journaled there; the cloud has not seen it (that is phase 2).
    expect((await owner.query(`select 1 from guest_order where id = $1`, [o.id])).rowCount).toBe(0);
    const site = new pg.Client({ connectionString: SITE_OWNER }); await site.connect();
    expect((await site.query(`select count(*)::int as n from journal where data->>'order' = $1 or data->>'id' = $1`, [o.id])).rows[0].n).toBeGreaterThan(0);
    expect((await site.query(`select journal_verify() as broken`)).rows[0].broken).toBeNull();
    await site.end();
  });

  it('picks up price changes and staff leaving from the cloud', async () => {
    const person = await staff('RUSTY', 'team');
    const t = await device('RUSTY');
    await owner.query(`update site_product set price_pence = 777 where site_id = (select id from site where code = 'RUSTY')
      and product_id = (select id from product where plu = $1)`, [COKE]);
    expect(await pullMaster(siteCfg, quiet)).toBe('updated');
    const login = await onSite(t.token, 'POST', '/v1/auth/pin', { pin: person.pin });
    expect(login.statusCode).toBe(200);
    const m = await onSite(t.token, 'GET', '/v1/menu', undefined, login.json().session);
    const coke = m.json().items.find((i: { plu: number }) => i.plu === COKE);
    expect(coke.price_pence).toBe(777);
    await owner.query(`delete from staff_site where staff_id = $1`, [person.id]);
    await pullMaster(siteCfg, quiet);
    expect((await onSite(t.token, 'POST', '/v1/auth/pin', { pin: person.pin })).statusCode).toBe(401);
  });

  it('keeps the site\'s own lock-outs when the cloud data arrives', async () => {
    const t = await device('RUSTY');
    await pullMaster(siteCfg, quiet);
    for (let i = 0; i < 3; i++) await onSite(t.token, 'POST', '/v1/auth/pin', { pin: '000000' });
    await owner.query(`update device set name = 'Renamed' where id = $1`, [t.id]);
    await pullMaster(siteCfg, quiet);
    const c = new pg.Client({ connectionString: SITE_OWNER }); await c.connect();
    const d = (await c.query(`select name, failed_pins from device where id = $1`, [t.id])).rows[0];
    await c.end();
    expect(d.name).toBe('Renamed');
    expect(d.failed_pins).toBe(3);
  });

  it('never holds the company-wide secrets, and another site\'s data never arrives', async () => {
    const c = new pg.Client({ connectionString: SITE_OWNER }); await c.connect();
    const keys = (await c.query(`select name, value from site_key`)).rows;
    const sites = (await c.query(`select code from site`)).rows.map((r) => r.code);
    const otherStaff = (await c.query(`select count(*)::int as n from staff_site where site_id <> (select id from site where code = 'RUSTY')`)).rows[0].n;
    await c.end();
    const values = keys.map((k) => k.value);
    expect(values).not.toContain(cfg.PIN_PEPPER);
    expect(values).not.toContain(cfg.DEVICE_TOKEN_PEPPER);
    expect(values).not.toContain(cfg.SESSION_SIGNING_KEY);
    expect(sites).toEqual(['RUSTY']);
    expect(otherStaff).toBe(0);
    // The API role on the site server cannot read the keys.
    await expect(sitePool.query(`select * from site_key`)).rejects.toThrow(/permission denied/);
  });

  it('a site PIN can only be recorded by someone who knows the real PIN', async () => {
    const person = await staff('RUSTY', 'manager');
    await expect(pool.query(`select store_site_pins($1, $2, $3::smallint[], $4::bytea[])`,
      [person.id, Buffer.alloc(32, 1), [3], [Buffer.alloc(32, 2)]])).rejects.toThrow(/not this person's PIN/);
    await expect(pool.query(`insert into staff_site_pin values ($1, 3, $2)`, [person.id, Buffer.alloc(32, 2)])).rejects.toThrow(/permission denied/);
  });

  it('only a site server can fetch master data, and only for its own site', async () => {
    const t = await device('RUSTY');
    expect((await cloud.inject({ method: 'GET', url: '/v1/sync/master', headers: { 'x-device-token': t.token } })).statusCode).toBe(403);
    expect((await cloud.inject({ method: 'GET', url: '/v1/sync/master' })).statusCode).toBe(401);
    const other = await enrolHub('OCB');
    const snap = (await cloud.inject({ method: 'GET', url: '/v1/sync/master', headers: { 'x-device-token': other } })).json();
    expect(snap.site).toBe('OCB');
    // A site server set up for the Rusty Gun refuses anything else, even from a genuine cloud.
    const wrong = { ...siteCfg, CLOUD_DEVICE_TOKEN: other };
    await expect(pullMaster(wrong, quiet)).rejects.toThrow(/OCB, not RUSTY/);
  });
});
