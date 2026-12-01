import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Auth } from '../auth.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

const Who = z.object({ pin: z.string().regex(/^\d{4,8}$/) }).strict();
const Clock = z.object({
  pin: z.string().regex(/^\d{4,8}$/),
  kind: z.enum(['start', 'break_start', 'break_finish', 'finish']),
  idempotencyKey: z.uuid(),
}).strict();

type State = { state: 'out' | 'in' | 'break'; since: Date | null; shift_start: Date | null };
const NEXT: Record<State['state'], string[]> = { out: ['start'], in: ['break_start', 'finish'], break: ['break_finish', 'finish'] };

/**
 * Clocking in and out at the till with a PIN (no need to sign in). Wrong PINs count towards
 * the till's PIN lock. Times are the server's. Events go to Workforce from the server.
 */
export async function clockRoutes(app: FastifyInstance, opts: { cfg: Config; pool: pg.Pool; auth: Auth }) {
  const { cfg, pool, auth } = opts;
  app.addHook('preHandler', async (req) => {
    const d = await auth.requireDevice(req);
    if (d.kind !== 'till') throw new HttpError(403, 'not_a_till', 'Clock in at a till');
  });
  const limit = { config: { rateLimit: { max: 20 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute' } } };

  async function person(req: FastifyRequest, pin: string) {
    const s = await auth.approverByPin(req, pin);
    if (!s) throw new HttpError(401, 'wrong_pin', 'PIN not recognised');
    return s;
  }
  const stateOf = async (c: pg.PoolClient | pg.Pool, staffId: number) =>
    (await c.query<State>(`select * from clock_state($1)`, [staffId])).rows[0]!;

  // Who is this, and are they in, out or on a break?
  app.post('/v1/clock/who', limit, async (req) => {
    const { pin } = Who.parse(req.body);
    const s = await person(req, pin);
    const st = await stateOf(pool, s.id);
    return { name: s.name, ...st, actions: NEXT[st.state] };
  });

  app.post('/v1/clock', limit, async (req) => {
    const b = Clock.parse(req.body);
    const s = await person(req, b.pin);
    return withTx(pool, { siteId: req.device!.siteId, deviceId: req.device!.id, staffId: s.id }, async (c) => {
      const prior = (await c.query<{ kind: string; at: Date; staff_id: string }>(`select kind, at, staff_id from clock_event where idempotency_key = $1`, [b.idempotencyKey])).rows[0];
      if (prior && Number(prior.staff_id) !== s.id) throw new HttpError(409, 'key_reused', 'Try again');
      const row = prior ?? (await c.query<{ kind: string; at: Date }>(
        `insert into clock_event (site_id, staff_id, device_id, kind, idempotency_key) values (app_site(), $1, app_device(), $2, $3) returning kind, at`,
        [s.id, b.kind, b.idempotencyKey])).rows[0]!;
      const st = await stateOf(c, s.id);
      return { name: s.name, kind: row.kind, at: row.at, ...st };
    });
  });

  // Who is clocked in at this site right now (names only), for the till's clock screen.
  app.get('/v1/clock/in', async (req) => withTx(pool, { siteId: req.device!.siteId, deviceId: req.device!.id }, async (c) => ({
    staff: (await c.query(
      `select s.display_name as name, x.state, x.shift_start
         from staff s join staff_site ss on ss.staff_id = s.id and ss.site_id = app_site() and s.active,
              lateral clock_state(s.id) x
        where x.state <> 'out' order by x.shift_start`)).rows,
  })));
}
