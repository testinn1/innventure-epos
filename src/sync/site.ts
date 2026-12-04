// Site server side: keeps this site's copy of the master data in step with the cloud, and
// loads the keys this site checks PINs and device tokens with.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { Config } from '../config.js';
import { applySnapshot, type MasterSnapshot } from './master.js';

type Log = { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };

/**
 * Puts this site's keys into the running config. The session key is made here once and kept;
 * the PIN and device keys come from the cloud with the first master data. Returns false until
 * they have arrived (nobody can sign in before then).
 */
export async function loadSiteKeys(cfg: Config): Promise<boolean> {
  const c = new pg.Client({ connectionString: cfg.DATABASE_OWNER_URL });
  await c.connect();
  try {
    await c.query(`insert into site_key (name, value) values ('session', $1) on conflict (name) do nothing`, [randomBytes(48).toString('base64')]);
    const keys = new Map((await c.query<{ name: string; value: string }>(`select name, value from site_key`)).rows.map((r) => [r.name, r.value]));
    cfg.SESSION_SIGNING_KEY = keys.get('session')!;
    if (keys.get('pin') && keys.get('device')) {
      cfg.PIN_PEPPER = keys.get('pin')!;
      cfg.DEVICE_TOKEN_PEPPER = keys.get('device')!;
      return true;
    }
    return false;
  } finally {
    await c.end();
  }
}

/** Fetches the master data from the cloud and applies it if it changed. Returns what happened. */
export async function pullMaster(cfg: Config, log: Log): Promise<'updated' | 'unchanged'> {
  const c = new pg.Client({ connectionString: cfg.DATABASE_OWNER_URL });
  await c.connect();
  try {
    const have = (await c.query<{ value: string }>(`select value from site_key where name = 'master_version'`)).rows[0]?.value;
    const res = await fetch(new URL('/v1/sync/master', cfg.CLOUD_URL), {
      headers: { 'x-device-token': cfg.CLOUD_DEVICE_TOKEN!, ...(have ? { 'if-none-match': `"${have}"` } : {}) },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 304) return 'unchanged';
    if (!res.ok) throw new Error(`The cloud answered ${res.status}`);
    const snap = await res.json() as MasterSnapshot;
    // A site server only ever takes its own site's data.
    if (snap.site !== cfg.SITE_CODE) throw new Error(`The cloud sent data for ${snap.site}, not ${cfg.SITE_CODE}`);
    await applySnapshot(c, snap);
    await loadSiteKeys(cfg);
    log.info({ version: snap.version }, 'master data updated from the cloud');
    return 'updated';
  } finally {
    await c.end();
  }
}
