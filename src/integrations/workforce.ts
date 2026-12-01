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
 */
export interface WorkforceSettings { baseUrl: string; token: string; timeoutMs?: number }
export interface WfUser { id: number; name: string; employeeId: string | null; active: boolean }
export interface WfTeam { id: number; name: string; locationId: number | null }

export interface Workforce {
  users(): Promise<WfUser[]>;
  teams(): Promise<WfTeam[]>;
  clockIn(p: { userId: number; type: string; at: Date; teamId: number | null }): Promise<number | null>;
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
  };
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
