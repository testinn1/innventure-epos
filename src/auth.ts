import type { FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import type pg from 'pg';
import type { Config } from './config.js';
import { HttpError } from './lib/errors.js';
import { keyedHash, PIN_PATTERN } from './lib/secrets.js';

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
  const signingKey = Buffer.from(cfg.SESSION_SIGNING_KEY, 'base64');

  /** Every till call must come from an enrolled, unrevoked device. */
  async function requireDevice(req: FastifyRequest): Promise<DeviceIdentity> {
    const token = req.headers['x-device-token'];
    if (typeof token !== 'string' || token.length < 40 || token.length > 100) {
      throw new HttpError(401, 'device_unknown', 'This device is not enrolled');
    }
    const hash = keyedHash(cfg.DEVICE_TOKEN_PEPPER, token);
    const { rows } = await pool.query<{ id: string; site_id: number; name: string; kind: 'till' | 'kitchen' | 'hub'; station: 'kitchen' | 'bar' | null }>(
      `select d.id, d.site_id, d.name, d.kind, d.station from device d join site s on s.id = d.site_id
        where d.token_hash = $1 and d.enrolled_at is not null and d.revoked_at is null and s.active`,
      [hash],
    );
    const d = rows[0];
    if (!d) throw new HttpError(401, 'device_unknown', 'This device is not enrolled');
    req.device = { id: d.id, siteId: d.site_id, name: d.name, kind: d.kind, station: d.station };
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
      ({ payload } = await jwtVerify(header.slice(7), signingKey, {
        issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'],
      }));
    } catch {
      throw new HttpError(401, 'signed_out', 'Sign in with your PIN');
    }
    if (payload.dev !== device.id || typeof payload.sub !== 'string' || typeof payload.jti !== 'string') {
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

  async function issueSession(staffId: number, deviceId: string, sessionId: string): Promise<string> {
    return new SignJWT({ dev: deviceId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(staffId))
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setJti(sessionId)
      .setIssuedAt()
      .setExpirationTime(`${cfg.SESSION_HOURS}h`)
      .sign(signingKey);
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

  return { requireDevice, requireStaff, staffByPin, issueSession, deviceHook, staffHook, kitchenHook, hubHook };
}

export type Auth = ReturnType<typeof makeAuth>;

export function roleAtLeast(role: Role, min: Role): boolean {
  const order: Role[] = ['team', 'supervisor', 'manager', 'admin'];
  return order.indexOf(role) >= order.indexOf(min);
}
