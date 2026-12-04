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
    // From now on every trading change here is noted for the cloud (see sync_track in 030_site_upload.sql).
    await c.query(`insert into site_key (name, value) values ('mode', 'site') on conflict (name) do nothing`);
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

const BATCH = 500;

/**
 * Sends what this site has traded since last time (rows and journal) to the cloud. Rows are
 * taken off the queue only once the cloud has stored them, so nothing is lost if the line
 * drops halfway; sending the same thing twice changes nothing. Returns how many rows went.
 */
export async function pushTrading(cfg: Config, log: Log): Promise<number> {
  const c = new pg.Client({ connectionString: cfg.DATABASE_OWNER_URL });
  await c.connect();
  try {
    let sent = 0;
    for (;;) {
      const queued = (await c.query<{ seq: string; tbl: string; pk: Record<string, unknown>; op: string }>(
        `select seq, tbl, pk, op from sync_out order by seq limit ${BATCH}`)).rows;
      const acked = Number((await c.query<{ value: string }>(`select value from site_key where name = 'journal_sent'`)).rows[0]?.value ?? 0);
      const journal = (await c.query(`select to_jsonb(j) as j from journal j where seq > $1 order by seq limit ${BATCH}`, [acked])).rows.map((r) => r.j);
      if (!queued.length && !journal.length) return sent;

      const tables: Record<string, unknown[]> = {};
      const deletes: Record<string, unknown[]> = {};
      const seen = new Set<string>();
      for (const q of [...queued].reverse()) {           // newest first: the row as it is now
        const key = `${q.tbl}:${JSON.stringify(q.pk)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const cols = Object.keys(q.pk);
        const row = (await c.query(`select to_jsonb(t) as r from "${q.tbl}" t where ${cols.map((k, i) => `"${k}"::text = $${i + 1}`).join(' and ')}`,
          cols.map((k) => String(q.pk[k])))).rows[0]?.r;
        if (row) (tables[q.tbl] ??= []).push(row);
        else (deletes[q.tbl] ??= []).push(q.pk);
      }
      const res = await fetch(new URL('/v1/sync/upload', cfg.CLOUD_URL), {
        method: 'POST',
        headers: { 'x-device-token': cfg.CLOUD_DEVICE_TOKEN!, 'content-type': 'application/json' },
        body: JSON.stringify({ tables, deletes, journal }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`The cloud refused the upload (${res.status}): ${body.slice(0, 300)}`);
      }
      // Stored: take exactly what was sent off the queue.
      await c.query('begin');
      if (queued.length) await c.query(`delete from sync_out where seq <= $1`, [queued[queued.length - 1]!.seq]);
      if (journal.length) {
        await c.query(`insert into site_key (name, value) values ('journal_sent', $1) on conflict (name) do update set value = excluded.value`,
          [String((journal[journal.length - 1] as { seq: number }).seq)]);
      }
      await c.query('commit');
      sent += queued.length + journal.length;
      if (queued.length < BATCH && journal.length < BATCH) {
        log.info({ sent }, 'trading sent to the cloud');
        return sent;
      }
    }
  } finally {
    await c.end();
  }
}
