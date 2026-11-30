import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { createDevice, createStaff } from '../src/admin.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { ADMIN_URL, FILE_DB, OWNER_URL, TEMPLATE_DB, testEnv } from './env.js';

// This file's own copy of the test database.
const adminClient = new pg.Client({ connectionString: ADMIN_URL });
await adminClient.connect();
await adminClient.query(`create database ${FILE_DB} template ${TEMPLATE_DB}`);
await adminClient.end();

export const cfg = loadConfig(testEnv as unknown as NodeJS.ProcessEnv);
export const pool = createPool(cfg.DATABASE_URL);
export const owner = new pg.Pool({ connectionString: OWNER_URL, max: 2 });

let app: FastifyInstance;
export async function getApp() {
  app ??= await buildApp(cfg, pool);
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
