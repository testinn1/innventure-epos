import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MAX_PIN_FAILURES, PIN_LOCK_MINUTES, type Auth } from '../auth.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { keyedHash, randomToken, siteKeyOf, storeSitePins } from '../lib/secrets.js';
import type pg from 'pg';

const EnrolBody = z.object({ code: z.string().regex(/^[A-Z2-9]{8}$/), }).strict();
/** Counts by address only: a caller cannot get a fresh allowance by inventing a device token. */
export const ipOnly = (req: { ip: string }) => `ip-only:${req.ip}`;
const PinBody = z.object({ pin: z.string().max(8) }).strict();

async function siteCode(c: pg.PoolClient, siteId: number) {
  return (await c.query<{ code: string }>(`select code from site where id = $1`, [siteId])).rows[0]!.code;
}

export async function authRoutes(app: FastifyInstance, opts: { cfg: Config; pool: pg.Pool; auth: Auth }) {
  const { cfg, pool, auth } = opts;

  // A new till swaps a one-time code (made by an admin with `npm run device:create`) for its secret.
  app.post('/v1/devices/enrol', { config: { rateLimit: { max: 5 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute', keyGenerator: ipOnly } } }, async (req) => {
    const { code } = EnrolBody.parse(req.body);
    const token = randomToken();
    const device = await withTx(pool, null, async (c) => {
      const { rows } = await c.query<{ id: string; site_id: number; name: string; kind: string; station: string | null }>(
        `update device set token_hash = $2, enrolled_at = now(), enrol_code_hash = null, enrol_expires_at = null
          where enrol_code_hash = $1 and enrol_expires_at > now() and revoked_at is null and enrolled_at is null
          returning id, site_id, name, kind, station`,
        [keyedHash(cfg.DEVICE_TOKEN_PEPPER, `enrol:${code}`), keyedHash(cfg.DEVICE_TOKEN_PEPPER, token)],
      );
      const d = rows[0];
      if (!d) throw new HttpError(400, 'bad_code', 'That code is wrong or has expired');
      // The site server's copy of the token check, made with that site's own key.
      await c.query(`update device set site_token_hash = $2 where id = $1`,
        [d.id, keyedHash(siteKeyOf(cfg.DEVICE_TOKEN_PEPPER, await siteCode(c, d.site_id), 'device'), token)]);
      await c.query(`select set_config('app.site_id', $1, true), set_config('app.device_id', $2, true)`, [String(d.site_id), d.id]);
      await c.query(`select journal_app_event('device.enrolled', $1)`, [{ device: d.id, name: d.name }]);
      return d;
    });
    // The secret is shown once and is never stored in readable form.
    return { deviceId: device.id, siteId: device.site_id, name: device.name, kind: device.kind, station: device.station, deviceToken: token };
  });

  app.post('/v1/auth/pin', {
    preHandler: auth.deviceHook,
    config: { rateLimit: { max: 10 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute' } },
  }, async (req) => {
    const device = req.device!;
    if (device.kind !== 'till') throw new HttpError(403, 'not_a_till', 'Nobody signs in on this device');
    const { pin } = PinBody.parse(req.body);
    const ctx = { siteId: device.siteId, deviceId: device.id };

    const outcome = await withTx(pool, ctx, async (c) => {
      const { rows } = await c.query<{ failed_pins: number; locked: boolean }>(
        `select failed_pins, coalesce(pin_locked_until > now(), false) as locked from device where id = $1 for update`,
        [device.id],
      );
      if (rows[0]?.locked) return { kind: 'locked' as const };

      const staff = await auth.staffByPin(c, pin, device.siteId);
      if (!staff) {
        const failures = (rows[0]?.failed_pins ?? 0) + 1;
        const lock = failures >= MAX_PIN_FAILURES;
        await c.query(
          `update device set failed_pins = $2,
                  pin_locked_until = case when $3 then now() + make_interval(mins => $4) else pin_locked_until end
            where id = $1`,
          [device.id, lock ? 0 : failures, lock, PIN_LOCK_MINUTES],
        );
        await c.query(`select journal_app_event($1, $2)`, [
          lock ? 'auth.device_locked' : 'auth.pin_failed', { device: device.id, failures },
        ]);
        return { kind: lock ? ('locked' as const) : ('wrong' as const) };
      }

      await c.query(`select set_config('app.staff_id', $1, true)`, [String(staff.id)]);
      const sessionId = randomUUID();
      // This session replaces whoever was signed in on this till.
      await c.query(`update device set failed_pins = 0, staff_session = $2 where id = $1`, [device.id, sessionId]);
      // So this person's PIN also works on the site servers they work at.
      if (cfg.EPOS_MODE === 'cloud') await storeSitePins(c, cfg.PIN_PEPPER, staff.id, pin);
      await c.query(`select journal_app_event('auth.login', $1)`, [{ device: device.id, session: sessionId }]);
      return { kind: 'ok' as const, staff, sessionId };
    });

    if (outcome.kind === 'locked') {
      throw new HttpError(423, 'locked', `Too many wrong PINs. This till is locked for ${PIN_LOCK_MINUTES} minutes`);
    }
    if (outcome.kind !== 'ok') throw new HttpError(401, 'wrong_pin', 'PIN not recognised');
    const token = await auth.issueSession(outcome.staff.id, device.id, outcome.sessionId);
    return { session: token, staff: { id: outcome.staff.id, name: outcome.staff.name, role: outcome.staff.role } };
  });

  app.post('/v1/auth/logout', { preHandler: auth.staffHook }, async (req) => {
    await withTx(pool, { siteId: req.device!.siteId, deviceId: req.device!.id, staffId: req.staff!.id }, (c) =>
      c.query(`with x as (update device set staff_session = null where id = $2 and staff_session = $3)
               select journal_app_event('auth.logout', $1)`, [{ session: req.staff!.sessionId }, req.device!.id, req.staff!.sessionId]));
    return { ok: true };
  });
}
