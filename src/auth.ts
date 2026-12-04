import type { FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import type pg from 'pg';
import type { Config } from './config.js';
import { withTx } from './db/pool.js';
import { HttpError } from './lib/errors.js';
import { keyedHash, siteKeyOf, PIN_PATTERN } from './lib/secrets.js';

export type Role = 'team' | 'supervisor' | 'manager' | 'admin';
export interface DeviceIdentity { id: string; siteId: number; name: string; kind: 'till' | 'kitchen' | 'hub'; station: 'kitchen' | 'bar' | null }
export interface StaffIdentity { id: number; name: string; role: Role; sessionId: string }

declare module 'fastify' {
  interface FastifyRequest {
    device?: DeviceIdentity;
    staff?: StaffIdentity;
  }
}

const ISSUER = 'innventure-epos';
const AUDIENCE = 'till';
export const MAX_PIN_FAILURES = 5;
export const PIN_LOCK_MINUTES = 5;

export function makeAuth(cfg: Config, pool: pg.Pool) {
  // The session currently signed in on each request's device (read with the device itself).
  const deviceSession = new WeakMap<FastifyRequest, string | null>();
  // Read when used: a site server only gets its key once its database is ready.
  const signingKey = () => Buffer.from(cfg.SESSION_SIGNING_KEY, 'base64');

  /** Every till call must come from an enrolled, unrevoked device. */
  async function requireDevice(req: FastifyRequest): Promise<DeviceIdentity> {
    const token = req.headers['x-device-token'];
    if (typeof token !== 'string' || token.length < 40 || token.length > 100) {
      throw new HttpError(401, 'device_unknown', 'This device is not enrolled');
    }
    // A site server that has not had its keys from the cloud yet cannot check anyone.
    if (!cfg.DEVICE_TOKEN_PEPPER) throw new HttpError(503, 'not_ready', 'This site server is still setting up');
    const hash = keyedHash(cfg.DEVICE_TOKEN_PEPPER, token);
    const { rows } = await pool.query<{ id: string; site_id: number; name: string; kind: 'till' | 'kitchen' | 'hub'; station: 'kitchen' | 'bar' | null; staff_session: string | null; code: string; needs_site_hash: boolean }>(
      `select d.id, d.site_id, d.name, d.kind, d.station, d.staff_session, s.code, d.site_token_hash is null as needs_site_hash
         from device d join site s on s.id = d.site_id
        where d.token_hash = $1 and d.enrolled_at is not null and d.revoked_at is null and s.active`,
      [hash],
    );
    const d = rows[0];
    if (!d) throw new HttpError(401, 'device_unknown', 'This device is not enrolled');
    // Devices enrolled before site servers existed get their site check the next time they call in.
    if (cfg.EPOS_MODE === 'cloud' && d.needs_site_hash) {
      await pool.query(`update device set site_token_hash = $2 where id = $1 and site_token_hash is null`,
        [d.id, keyedHash(siteKeyOf(cfg.DEVICE_TOKEN_PEPPER, d.code, 'device'), token)]).catch(() => undefined);
    }
    req.device = { id: d.id, siteId: d.site_id, name: d.name, kind: d.kind, station: d.station };
    deviceSession.set(req, d.staff_session);
    return req.device;
  }

  /** A signed-in staff member, on the same device their session was issued to, still active at this site. */
  async function requireStaff(req: FastifyRequest): Promise<StaffIdentity> {
    const device = req.device ?? (await requireDevice(req));
    // Kitchen screens never have anyone signed in, so they can never take orders or money.
    if (device.kind !== 'till') throw new HttpError(403, 'not_a_till', 'This screen cannot take orders');
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new HttpError(401, 'signed_out', 'Sign in with your PIN');
    let payload;
    try {
      ({ payload } = await jwtVerify(header.slice(7), signingKey(), {
        issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'],
      }));
    } catch {
      throw new HttpError(401, 'signed_out', 'Sign in with your PIN');
    }
    if (payload.dev !== device.id || typeof payload.sub !== 'string' || typeof payload.jti !== 'string'
        || payload.jti !== deviceSession.get(req)) {
      throw new HttpError(401, 'signed_out', 'Sign in with your PIN');
    }
    // Role and status are read fresh, so removing someone takes effect immediately.
    const { rows } = await pool.query<{ id: string; display_name: string; role: Role }>(
      `select s.id, s.display_name, ss.role from staff s join staff_site ss on ss.staff_id = s.id
        where s.id = $1 and ss.site_id = $2 and s.active`,
      [payload.sub, device.siteId],
    );
    const s = rows[0];
    if (!s) throw new HttpError(401, 'signed_out', 'Sign in with your PIN');
    req.staff = { id: Number(s.id), name: s.display_name, role: s.role, sessionId: payload.jti };
    return req.staff;
  }

  /** Finds the active staff member with this PIN who works at the site, or null. */
  async function staffByPin(client: pg.PoolClient | pg.Pool, pin: string, siteId: number) {
    if (!PIN_PATTERN.test(pin)) return null;
    const { rows } = await client.query<{ id: string; display_name: string; role: Role }>(
      `select s.id, s.display_name, ss.role from staff s join staff_site ss on ss.staff_id = s.id
        where s.pin_lookup = $1 and ss.site_id = $2 and s.active`,
      [keyedHash(cfg.PIN_PEPPER, pin), siteId],
    );
    const s = rows[0];
    return s ? { id: Number(s.id), name: s.display_name, role: s.role } : null;
  }

  /**
   * A PIN typed to approve something (void, discount, refund, cash...). Wrong PINs count
   * towards the same lock as signing in, so approvals cannot be used to guess a manager's
   * PIN. Counting and the journal entry are committed on their own, even though the request
   * that asked for approval then fails.
   */
  async function approverByPin(req: FastifyRequest, pin: string) {
    const device = req.device!;
    const st = (await pool.query<{ locked: boolean }>(
      `select coalesce(pin_locked_until > now(), false) as locked from device where id = $1`, [device.id])).rows[0];
    if (st?.locked) throw new HttpError(423, 'locked', `Too many wrong PINs. This till is locked for ${PIN_LOCK_MINUTES} minutes`);
    const s = await staffByPin(pool, pin, device.siteId);
    if (s) return s;
    await withTx(pool, { siteId: device.siteId, staffId: req.staff?.id, deviceId: device.id }, async (c) => {
      const r = (await c.query<{ failed_pins: number }>(
        `update device set failed_pins = failed_pins + 1 where id = $1 returning failed_pins`, [device.id])).rows[0]!;
      const lock = r.failed_pins >= MAX_PIN_FAILURES;
      if (lock) {
        await c.query(`update device set failed_pins = 0, pin_locked_until = now() + make_interval(mins => $2) where id = $1`, [device.id, PIN_LOCK_MINUTES]);
      }
      await c.query(`select journal_app_event($1, $2)`, [lock ? 'auth.device_locked' : 'auth.pin_failed',
        { device: device.id, failures: r.failed_pins, approval: req.routeOptions.url }]);
    });
    return null;
  }

  /** Records a refused approval in the journal, committed even though the request fails. */
  async function refused(req: FastifyRequest) {
    await withTx(pool, { siteId: req.device!.siteId, staffId: req.staff?.id, deviceId: req.device!.id }, (c) =>
      c.query(`select journal_app_event('approval.refused', $1)`, [{ path: req.routeOptions.url }]));
  }

  async function issueSession(staffId: number, deviceId: string, sessionId: string): Promise<string> {
    return new SignJWT({ dev: deviceId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(staffId))
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setJti(sessionId)
      .setIssuedAt()
      .setExpirationTime(`${cfg.SESSION_HOURS}h`)
      .sign(signingKey());
  }

  async function requireKitchen(req: FastifyRequest): Promise<DeviceIdentity> {
    const device = await requireDevice(req);
    if (device.kind !== 'kitchen') throw new HttpError(403, 'not_a_kitchen_screen', 'This is not a kitchen screen');
    return device;
  }

  async function requireHub(req: FastifyRequest): Promise<DeviceIdentity> {
    const device = await requireDevice(req);
    if (device.kind !== 'hub') throw new HttpError(403, 'not_a_hub', 'This is not a site hub');
    return device;
  }

  const hubHook = async (req: FastifyRequest, _reply: FastifyReply) => { await requireHub(req); };
  const kitchenHook = async (req: FastifyRequest, _reply: FastifyReply) => { await requireKitchen(req); };
  const deviceHook = async (req: FastifyRequest, _reply: FastifyReply) => { await requireDevice(req); };
  const staffHook = async (req: FastifyRequest, _reply: FastifyReply) => { await requireStaff(req); };

  return { requireDevice, requireStaff, staffByPin, approverByPin, refused, issueSession, deviceHook, staffHook, kitchenHook, hubHook };
}

export type Auth = ReturnType<typeof makeAuth>;

export function roleAtLeast(role: Role, min: Role): boolean {
  const order: Role[] = ['team', 'supervisor', 'manager', 'admin'];
  return order.indexOf(role) >= order.indexOf(min);
}
