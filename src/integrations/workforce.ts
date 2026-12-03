import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';

/**
 * Workforce.com (formerly Tanda), API v2. Authentication is a bearer token made on
 * Workforce's API access tokens page (password-grant tokens do not expire) with the user,
 * device and department scopes.
 *
 *   GET  /api/v2/users        staff (id, name, employee_id, department_ids, active)
 *   GET  /api/v2/departments  teams (id, location_id, name)
 *   POST /api/v2/clockins     { user_id, type: start|finish|break_start|break_finish, time (unix), department_id? }
 *
 * Demand data for scheduling (needs the datastream scope as well):
 *   GET  /api/v2/locations                      sites (id, name)
 *   POST /api/v2/datastreams                    { name, data_interval: 900, default_stat_type } (same name = same stream)
 *   POST /api/v2/datastreamjoins                { data_stream_id, data_streamable_id, data_streamable_type: Location }
 *   PUT  /api/v2/datastreamjoins/:id            { data_streamable_id }
 *   POST /api/v2/storestats/for_datastream      { stats: [{ datastream_id, time, stat, type }] } replaces the
 *                                               stream's figures across the times sent
 */
export interface WorkforceSettings { baseUrl: string; token: string; timeoutMs?: number }
export interface WfUser { id: number; name: string; employeeId: string | null; active: boolean }
export interface WfTeam { id: number; name: string; locationId: number | null }
export interface WfLocation { id: number; name: string }
export interface WfStat { datastream_id: number; time: number; stat: number; type: string }

export interface Workforce {
  users(): Promise<WfUser[]>;
  teams(): Promise<WfTeam[]>;
  clockIn(p: { userId: number; type: string; at: Date; teamId: number | null }): Promise<number | null>;
  locations(): Promise<WfLocation[]>;
  stream(name: string, type: string): Promise<number>;
  joins(): Promise<{ id: number; streamId: number; locationId: number | null }[]>;
  join(streamId: number, locationId: number): Promise<number>;
  moveJoin(joinId: number, locationId: number): Promise<void>;
  stats(stats: WfStat[]): Promise<void>;
}

export class WorkforceError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export function makeWorkforce(s: WorkforceSettings): Workforce {
  const base = s.baseUrl.replace(/\/+$/, '');
  const timeout = s.timeoutMs ?? 15_000;
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `bearer ${s.token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
    } catch { throw new WorkforceError('Could not reach Workforce'); }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new WorkforceError('Workforce refused the API token (check it and its scopes)', res.status);
    if (!res.ok) throw new WorkforceError(`Workforce ${method} ${path} failed (${res.status})${text ? `: ${text.slice(0, 160)}` : ''}`, res.status);
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new WorkforceError('Workforce sent back something unexpected'); }
  }
  const arr = (j: unknown) => (Array.isArray(j) ? j : []) as Record<string, unknown>[];
  return {
    async users() {
      return arr(await call('GET', '/api/v2/users')).flatMap((u) => typeof u.id === 'number' ? [{
        id: u.id, name: String(u.name ?? '').slice(0, 80),
        employeeId: u.employee_id == null || u.employee_id === '' ? null : String(u.employee_id).slice(0, 40),
        active: u.active !== false,
      }] : []);
    },
    async teams() {
      return arr(await call('GET', '/api/v2/departments')).flatMap((t) => typeof t.id === 'number' ? [{
        id: t.id, name: String(t.name ?? '').slice(0, 80), locationId: typeof t.location_id === 'number' ? t.location_id : null,
      }] : []);
    },
    async clockIn({ userId, type, at, teamId }) {
      const j = await call('POST', '/api/v2/clockins', {
        user_id: userId, type, time: Math.floor(at.getTime() / 1000), ...(teamId ? { department_id: teamId } : {}),
      }) as { id?: unknown } | null;
      return typeof j?.id === 'number' ? j.id : null;
    },
    async locations() {
      return arr(await call('GET', '/api/v2/locations')).flatMap((l) => typeof l.id === 'number' ? [{ id: l.id, name: String(l.name ?? l.short_name ?? l.id).slice(0, 80) }] : []);
    },
    async stream(name, type) {
      const j = await call('POST', '/api/v2/datastreams', { name, data_interval: 900, default_stat_type: type }) as { id?: unknown } | null;
      if (typeof j?.id !== 'number') throw new WorkforceError('Workforce did not return the data stream id');
      return j.id;
    },
    async joins() {
      return arr(await call('GET', '/api/v2/datastreamjoins')).flatMap((x) => typeof x.id === 'number' && typeof x.data_stream_id === 'number' ? [{
        id: x.id, streamId: x.data_stream_id, locationId: x.data_streamable_type === 'Location' && typeof x.data_streamable_id === 'number' ? x.data_streamable_id : null,
      }] : []);
    },
    async join(streamId, locationId) {
      const j = await call('POST', '/api/v2/datastreamjoins', { data_stream_id: streamId, data_streamable_id: locationId, data_streamable_type: 'Location' }) as { id?: unknown } | null;
      if (typeof j?.id !== 'number') throw new WorkforceError('Workforce did not return the data stream join id');
      return j.id;
    },
    async moveJoin(joinId, locationId) {
      await call('PUT', `/api/v2/datastreamjoins/${joinId}`, { data_streamable_id: locationId, data_streamable_type: 'Location' });
    },
    async stats(stats) {
      if (stats.length) await call('POST', '/api/v2/storestats/for_datastream', { stats });
    },
  };
}

// ---------------------------------------------------------------- demand data for scheduling

export const METRICS = [
  { metric: 'sales', label: 'Sales (£ ex VAT)' },
  { metric: 'covers', label: 'Covers' },
  { metric: 'plates', label: 'Plates' },
  { metric: 'glasses', label: 'Glasses' },
] as const;

/** The UK date today, as YYYY-MM-DD. */
const ukDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);

/**
 * Makes each linked site's four data streams (once), then sends 15-minute figures for today,
 * yesterday and any days asked for (backfill). A whole day is sent at a time, which replaces
 * what Workforce had for that day, so late changes (voids, bills moved) correct themselves.
 * Days whose figures have not changed are not sent again.
 */
export async function sendDemand(pool: pg.Pool, wf: Workforce, log?: FastifyBaseLogger, now = new Date(), maxDays = 14) {
  const sites = (await pool.query<{ id: number; name: string; location: number }>(
    `select id, name, workforce_location_id as location from site where workforce_location_id is not null order by id`)).rows;
  if (!sites.length) return 0;
  let joins: Awaited<ReturnType<Workforce['joins']>> | null = null;
  const today = ukDay(now);
  const yesterday = ukDay(new Date(now.getTime() - 86_400_000));
  let sent = 0;
  for (const site of sites) {
    // Streams and joins.
    const have = new Map((await pool.query<{ metric: string; datastream_id: number; join_id: number | null; location_id: number | null }>(
      `select metric, datastream_id, join_id, location_id from workforce_stream where site_id = $1`, [site.id])).rows.map((r) => [r.metric, r]));
    for (const m of METRICS) {
      let row = have.get(m.metric);
      if (!row) {
        const id = await wf.stream(`EPOS ${site.name}: ${m.label}`, m.metric);
        await pool.query(`insert into workforce_stream (site_id, metric, datastream_id) values ($1, $2, $3) on conflict (site_id, metric) do update set datastream_id = excluded.datastream_id`, [site.id, m.metric, id]);
        row = { metric: m.metric, datastream_id: id, join_id: null, location_id: null };
        have.set(m.metric, row);
      }
      if (row.location_id !== site.location) {
        joins ??= await wf.joins();
        const existing = row.join_id ?? joins.find((j) => j.streamId === row!.datastream_id)?.id ?? null;
        if (existing) await wf.moveJoin(existing, site.location);
        const joinId = existing ?? await wf.join(row.datastream_id, site.location);
        await pool.query(`update workforce_stream set join_id = $3, location_id = $4 where site_id = $1 and metric = $2`, [site.id, m.metric, joinId, site.location]);
        row.join_id = joinId; row.location_id = site.location;
      }
    }
    // Days to send: today, yesterday, and any backfill asked for.
    const extra = (await pool.query<{ day: string }>(
      `select to_char(day, 'YYYY-MM-DD') as day from workforce_demand_day where site_id = $1 and hash is null and day < $2::date - 1 order by day desc limit $3`,
      [site.id, today, maxDays])).rows.map((r) => r.day);
    for (const day of [today, yesterday, ...extra]) {
      try {
        const rows = (await pool.query<{ at: Date; sales_pence: string; covers: string; plates: string; glasses: string }>(
          `select * from workforce_demand($1, $2::date)`, [site.id, day])).rows;
        const stats: WfStat[] = [];
        for (const r of rows) {
          const time = Math.floor(r.at.getTime() / 1000);
          const v = { sales: Number(r.sales_pence) / 100, covers: Number(r.covers), plates: Number(r.plates), glasses: Number(r.glasses) };
          for (const m of METRICS) stats.push({ datastream_id: have.get(m.metric)!.datastream_id, time, stat: v[m.metric], type: m.metric });
        }
        const hash = createHash('sha256').update(JSON.stringify(stats)).digest('hex');
        const prev = (await pool.query<{ hash: string | null }>(`select hash from workforce_demand_day where site_id = $1 and day = $2`, [site.id, day])).rows[0];
        if (prev?.hash === hash) continue;
        await wf.stats(stats);
        await pool.query(
          `insert into workforce_demand_day (site_id, day, hash, sent_at, last_error) values ($1, $2, $3, now(), null)
           on conflict (site_id, day) do update set hash = excluded.hash, sent_at = now(), last_error = null`, [site.id, day, hash]);
        sent++;
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        await pool.query(
          `insert into workforce_demand_day (site_id, day, last_error) values ($1, $2, $3)
           on conflict (site_id, day) do update set last_error = excluded.last_error`, [site.id, day, msg]);
        log?.warn({ site: site.id, day, err: msg }, 'Workforce demand not sent');
        if (err instanceof WorkforceError && (err.status === undefined || err.status === 401 || err.status === 403)) return sent;
      }
    }
  }
  return sent;
}

const BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240];

/** Sends waiting clock events, oldest first, so Workforce sees them in order for each person. */
export async function sendClockEvents(pool: pg.Pool, wf: Workforce, log?: FastifyBaseLogger, limit = 50) {
  const due = (await pool.query<{ id: string; staff_id: string; kind: string; at: Date; attempts: number; workforce_user_id: number | null; team_id: number | null }>(
    `select * from clock_events_due($1)`, [limit])).rows;
  const blocked = new Set<string>(); // once one event for a person fails, hold their later ones back
  let sent = 0;
  for (const e of due) {
    if (blocked.has(e.staff_id)) continue;
    if (!e.workforce_user_id) {
      await pool.query(`select clock_event_wait($1, $2)`, [e.id, 'Not linked to a Workforce user yet']);
      blocked.add(e.staff_id);
      continue;
    }
    try {
      const id = await wf.clockIn({ userId: e.workforce_user_id, type: e.kind, at: e.at, teamId: e.team_id });
      await pool.query(`select clock_event_result($1, true, $2, null, 0)`, [e.id, id]);
      sent++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await pool.query(`select clock_event_result($1, false, null, $2, $3)`, [e.id, msg, BACKOFF_MIN[Math.min(e.attempts, BACKOFF_MIN.length - 1)]]);
      blocked.add(e.staff_id);
      log?.warn({ clock: e.id, err: msg }, 'Workforce clock-in not sent');
      if (err instanceof WorkforceError && (err.status === undefined || err.status === 401 || err.status === 403)) break;
    }
  }
  return sent;
}
