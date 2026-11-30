import type { Dojo } from '../payments/dojo.js';
// Home Office back office. Every change goes through the database as the signed-in manager,
// whose session the database itself checks; see migration 006.
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { createDevice, createStaff } from '../admin.js';
import type { Config } from '../config.js';
import { applyPlan, buildPlan } from '../import/tevalis.js';
import { HttpError } from '../lib/errors.js';
import { testTicket } from '../print/tickets.js';

const COOKIE = 'epos_admin';
const Email = z.string().trim().toLowerCase().email().max(120);
const Password = z.string().min(12).max(72);
const Name = z.string().trim().min(1).max(60);
const SiteCode = z.string().regex(/^[A-Z]{2,8}$/);
const Course = z.enum(['none', 'drinks', 'small', 'large', 'dessert']);
const Station = z.enum(['kitchen', 'bar', 'none']);
const Pence = z.number().int().min(0).max(1_000_000);
const Role = z.enum(['team', 'supervisor', 'manager', 'admin']);

function readCookie(req: FastifyRequest): string | null {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) { const t = v.join('='); return /^[0-9a-f]{64}$/.test(t) ? t : null; }
  }
  return null;
}

export async function adminRoutes(app: FastifyInstance, opts: { cfg: Config; pool: pg.Pool; dojo: Dojo | null }) {
  const { cfg, pool, dojo } = opts;
  const secure = cfg.NODE_ENV === 'production';
  const setCookie = (reply: FastifyReply, token: string, maxAge: number) =>
    reply.header('set-cookie', `${COOKIE}=${token}; Path=/v1/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);

  // Cross-site requests cannot set this header, and the cookie is SameSite=Strict as well.
  app.addHook('preHandler', async (req) => {
    if (req.method !== 'GET' && req.headers['x-epos-admin'] !== '1') throw new HttpError(403, 'forbidden', 'Not allowed');
  });

  /** Runs fn as the signed-in manager. The database decides whether the session is valid. */
  async function asAdmin<T>(req: FastifyRequest, fn: (c: pg.PoolClient, me: { id: number; role: string }) => Promise<T>): Promise<T> {
    const token = readCookie(req);
    if (!token) throw new HttpError(401, 'signed_out', 'Please sign in');
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.admin_token', $1, true)`, [token]);
      const { rows } = await c.query<{ id: string | null; role: string | null }>('select app_admin() as id, app_admin_role() as role');
      if (!rows[0]?.id) throw new HttpError(401, 'signed_out', 'Please sign in');
      await c.query('select admin_touch()');
      const out = await fn(c, { id: Number(rows[0].id), role: rows[0].role! });
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // ------------------------------------------------------------ signing in

  app.get('/v1/admin/state', async (req) => {
    const setupNeeded = (await pool.query(`select not exists (select 1 from admin_user) as v`)).rows[0].v as boolean;
    let me = null;
    if (readCookie(req)) {
      me = await asAdmin(req, async (c, who) => (await c.query(
        `select id, email, display_name, role, must_change_password from admin_user where id = $1`, [who.id])).rows[0]).catch(() => null);
    }
    return { setupNeeded, setupEnabled: setupNeeded && !!cfg.ADMIN_SETUP_CODE, me };
  });

  app.post('/v1/admin/setup', { config: { rateLimit: { max: 5 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({ code: z.string().max(200), email: Email, name: Name, password: Password }).strict().parse(req.body);
    const expected = Buffer.from(cfg.ADMIN_SETUP_CODE ?? '');
    const given = Buffer.from(b.code);
    if (!cfg.ADMIN_SETUP_CODE || expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw new HttpError(403, 'bad_code', 'That set-up code is not right');
    }
    await pool.query('select admin_setup($1, $2, $3)', [b.email, b.name, b.password]);
    return { ok: true };
  });

  app.post('/v1/admin/login', { config: { rateLimit: { max: 10 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = z.object({ email: Email, password: z.string().max(200), code: z.string().max(10).optional() }).strict().parse(req.body);
    const { rows } = await pool.query<{ r: { status: string; token?: string; secret?: string; otpauth?: string; must_change_password?: boolean } }>(
      'select admin_login($1, $2, $3, $4, $5) as r', [b.email, b.password, b.code ?? null, req.ip, req.headers['user-agent'] ?? '']);
    const r = rows[0]!.r;
    if (r.status === 'ok') {
      setCookie(reply, r.token!, 12 * 3600);
      return { status: 'ok', mustChangePassword: r.must_change_password };
    }
    if (r.status === 'enrol') return { status: 'enrol', secret: r.secret, otpauth: r.otpauth };
    if (r.status === 'need_code') return { status: 'need_code' };
    if (r.status === 'locked') throw new HttpError(423, 'locked', 'Too many tries. Locked for 15 minutes.');
    throw new HttpError(401, 'bad', 'Email, password or code not recognised');
  });

  app.post('/v1/admin/logout', async (req, reply) => {
    await asAdmin(req, (c) => c.query('select admin_logout()')).catch(() => {});
    setCookie(reply, '', 0);
    return { ok: true };
  });

  app.post('/v1/admin/password', async (req) => {
    const b = z.object({ current: z.string().max(200), next: Password }).strict().parse(req.body);
    await asAdmin(req, (c) => c.query('select admin_change_password($1, $2)', [b.current, b.next]));
    return { ok: true };
  });

  // ------------------------------------------------------------ managers

  app.get('/v1/admin/managers', async (req) => asAdmin(req, async (c) => ({
    managers: (await c.query(`select id, email, display_name, role, active, totp_enabled, locked_until, last_login_at
                                from admin_user order by display_name`)).rows,
  })));

  app.post('/v1/admin/managers', async (req) => {
    const b = z.object({ email: Email, name: Name, role: z.enum(['admin', 'editor']), password: Password }).strict().parse(req.body);
    return asAdmin(req, async (c) => ({ id: (await c.query('select admin_create_user($1, $2, $3, $4) as id', [b.email, b.name, b.role, b.password])).rows[0].id }));
  });

  app.post('/v1/admin/managers/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const b = z.object({ active: z.boolean(), reset2fa: z.boolean().default(false) }).strict().parse(req.body);
    await asAdmin(req, (c) => c.query('select admin_update_user($1, $2, $3)', [id, b.active, b.reset2fa]));
    return { ok: true };
  });

  // ------------------------------------------------------------ sites and products

  app.get('/v1/admin/sites', async (req) => asAdmin(req, async (c) => ({
    sites: (await c.query(`select id, code, name, site_type, service_charge_bp, float_pence, active, legal_name, address, phone, vat_number, receipt_footer,
                                  encode(logo_bitmap, 'base64') as logo, logo_width, logo_height
                             from site order by name`)).rows,
  })));

  // What prints at the top and bottom of each site's receipts, and its service charge.
  app.post('/v1/admin/sites/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const opt = (n: number) => z.string().trim().max(n).nullable().transform((v) => v || null);
    const b = z.object({
      legalName: opt(80), address: opt(200), phone: opt(30), receiptFooter: opt(200),
      vatNumber: z.string().trim().toUpperCase().transform((v) => v.replace(/\s/g, '')).pipe(z.string().regex(/^((GB)?\d{9}(\d{3})?)?$/, 'A VAT number is GB followed by 9 digits')).nullable().transform((v) => v || null),
      serviceChargePercent: z.number().min(0).max(25),
      floatPence: z.number().int().min(0).max(1_000_000).optional(),
    }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      await c.query(`update site set legal_name = $2, address = $3, phone = $4, vat_number = $5, receipt_footer = $6, service_charge_bp = $7 where code = $1`,
        [code, b.legalName, b.address, b.phone, b.vatNumber, b.receiptFooter, Math.round(b.serviceChargePercent * 100)]);
      if (b.floatPence !== undefined) await c.query(`update site set float_pence = $2 where code = $1`, [code, b.floatPence]);
      return { ok: true };
    });
  });

  // The receipt logo, already turned into printer dots by the browser. Only its shape is
  // checked here: a 1-bit bitmap, a whole number of bytes per row, within printer limits.
  app.post('/v1/admin/sites/:code/logo', { bodyLimit: 100 * 1024 }, async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.union([
      z.object({ remove: z.literal(true) }).strict(),
      z.object({ width: z.number().int().min(8).max(576).multipleOf(8), height: z.number().int().min(1).max(400), bitmap: z.base64().max(40_000) }).strict(),
    ]).parse(req.body);
    return asAdmin(req, async (c) => {
      if ('remove' in b) {
        await c.query(`update site set logo_bitmap = null, logo_width = null, logo_height = null where code = $1`, [code]);
        return { ok: true };
      }
      const bits = Buffer.from(b.bitmap, 'base64');
      if (bits.length !== (b.width / 8) * b.height) throw new HttpError(400, 'bad_request', 'The logo data does not match its size');
      await c.query(`update site set logo_bitmap = $2, logo_width = $3, logo_height = $4 where code = $1`, [code, bits, b.width, b.height]);
      return { ok: true };
    });
  });

  app.get('/v1/admin/reports', async (req) => {
    const q = z.object({ site: SiteCode.optional() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      reports: (await c.query(
        `select z.id, s.code as site, s.name as site_name, z.number, z.from_at, z.to_at, z.totals, z.cash_expected, z.cash_counted,
                z.variance, z.variance_reason, st.display_name as made_by
           from z_report z join site s on s.id = z.site_id join staff st on st.id = z.made_by
          where ($1::text is null or s.code = $1) order by z.to_at desc limit 60`, [q.site ?? null])).rows,
    }));
  });

  app.get('/v1/admin/products', async (req) => {
    const q = z.object({ q: z.string().max(60).default(''), site: SiteCode.optional(), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    return asAdmin(req, async (c) => {
      const { rows } = await c.query(
        `select p.plu, p.name, p.category, p.default_course as course, p.station, p.master_price_pence, p.active,
                vc.code as vat, count(sp.*) filter (where sp.available)::int as sites,
                count(sp.*) filter (where sp.available and sp.price_pence is not null)::int as site_prices,
                ${q.site ? `max(case when s.code = $3 then coalesce(sp.price_pence, p.master_price_pence) end)` : 'null'} as site_price,
                ${q.site ? `bool_or(s.code = $3 and sp.available)` : 'null'} as at_site,
                count(*) over ()::int as total
           from product p join vat_code vc on vc.id = p.vat_code_id
           left join site_product sp on sp.product_id = p.id left join site s on s.id = sp.site_id
          where ($1 = '' or p.name ilike '%' || $1 || '%' or p.plu::text = $1 or p.category ilike '%' || $1 || '%')
          group by p.id, vc.code
          ${q.site ? 'having bool_or(s.code = $3)' : ''}
          order by p.category nulls last, p.name limit 100 offset $2`,
        q.site ? [q.q, q.offset, q.site] : [q.q, q.offset]);
      return { total: rows[0]?.total ?? 0, products: rows };
    });
  });

  app.get('/v1/admin/products/:plu', async (req) => {
    const plu = z.coerce.number().int().positive().parse((req.params as { plu: string }).plu);
    return asAdmin(req, async (c) => {
      const p = (await c.query(
        `select p.id, p.plu, p.name, p.category, p.measure, p.default_course as course, p.station, p.master_price_pence,
                p.service_charge_exempt, p.sold_by_weight, p.active, vc.code as vat
           from product p join vat_code vc on vc.id = p.vat_code_id where p.plu = $1`, [plu])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'No product with that PLU');
      const sites = (await c.query(
        `select s.id, s.code, s.name, sp.available, sp.price_pence, sp.name_override
           from site s left join site_product sp on sp.site_id = s.id and sp.product_id = $1 order by s.name`, [p.id])).rows;
      const history = (await c.query(
        `select j.at, j.event, j.site_id, j.data, a.display_name as by
           from journal j left join admin_user a on a.id = (j.data->>'admin')::bigint
          where (j.event = 'product.change' and (j.data->>'plu')::int = $1)
             or (j.event = 'site_product.change' and (j.data->>'product')::bigint = $2)
          order by j.seq desc limit 30`, [plu, p.id])).rows;
      return { product: p, sites, history };
    });
  });

  const ProductBody = z.object({
    name: z.string().trim().min(1).max(80), category: z.string().trim().max(60).nullable().optional(),
    measure: z.string().trim().max(30).nullable().optional(),
    vat: z.enum(['STD', 'ZERO', 'NA', 'RED']), course: Course, station: Station, masterPricePence: Pence,
    serviceChargeExempt: z.boolean().default(false), active: z.boolean().default(true),
  }).strict();

  app.post('/v1/admin/products', async (req) => {
    const b = ProductBody.extend({ plu: z.number().int().min(1).max(999_999_999) }).parse(req.body);
    return asAdmin(req, async (c) => {
      await c.query(
        `insert into product (plu, name, category, vat_code_id, default_course, station, master_price_pence, service_charge_exempt, active, measure)
         select $1, $2, $3, id, $5, $6, $7, $8, $9, $10 from vat_code where code = $4`,
        [b.plu, b.name, b.category ?? null, b.vat, b.course, b.station, b.masterPricePence, b.serviceChargeExempt, b.active, b.measure || null]);
      return { plu: b.plu };
    });
  });

  app.post('/v1/admin/products/:plu', async (req) => {
    const plu = z.coerce.number().int().positive().parse((req.params as { plu: string }).plu);
    const b = ProductBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(
        `update product set name = $2, category = $3, vat_code_id = (select id from vat_code where code = $4),
                default_course = $5, station = $6, master_price_pence = $7, service_charge_exempt = $8, active = $9,
                measure = $10
          where plu = $1`, [plu, b.name, b.category ?? null, b.vat, b.course, b.station, b.masterPricePence, b.serviceChargeExempt, b.active, b.measure || null]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'No product with that PLU');
      return { ok: true };
    });
  });

  // Whether a site sells a product, and at what price (null = the master price).
  app.post('/v1/admin/products/:plu/sites/:site', async (req) => {
    const { plu, site } = z.object({ plu: z.coerce.number().int().positive(), site: SiteCode }).parse(req.params);
    const b = z.object({ available: z.boolean(), pricePence: Pence.nullable(), name: z.string().trim().min(1).max(80).nullable().default(null) }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(
        `insert into site_product (site_id, product_id, available, price_pence, name_override)
         select s.id, p.id, $3, $4, $5 from site s, product p where s.code = $2 and p.plu = $1
         on conflict (site_id, product_id) do update set available = excluded.available,
           price_pence = excluded.price_pence, name_override = excluded.name_override`,
        [plu, site, b.available, b.pricePence, b.name]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'No such product or site');
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ Tevalis import

  app.post('/v1/admin/import/tevalis', { bodyLimit: 25 * 1024 * 1024 }, async (req) => {
    const b = z.object({ csv: z.string().min(1).max(20 * 1024 * 1024), apply: z.boolean() }).strict().parse(req.body);
    let plan;
    try { plan = buildPlan(b.csv); } catch (e) { throw new HttpError(400, 'bad_file', (e as Error).message); }
    if (!b.apply) return { summary: plan.summary, issues: plan.issues };
    return asAdmin(req, async (c) => {
      // A full import touches thousands of rows, each one checked and journaled.
      await c.query(`set local statement_timeout = '180s'`);
      return { summary: plan.summary, issues: plan.issues, applied: await applyPlan(c, plan) };
    });
  });

  // ------------------------------------------------------------ staff

  app.get('/v1/admin/staff', async (req) => {
    const q = z.object({ site: SiteCode.optional() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      staff: (await c.query(
        `select st.id, st.display_name, st.active, st.created_at,
                coalesce(json_agg(json_build_object('site', s.code, 'role', ss.role) order by s.code)
                         filter (where s.id is not null), '[]') as sites
           from staff st left join staff_site ss on ss.staff_id = st.id left join site s on s.id = ss.site_id
          group by st.id
         ${q.site ? 'having bool_or(s.code = $1)' : ''}
          order by st.active desc, st.display_name`, q.site ? [q.site] : [])).rows,
    }));
  });

  // The PIN is shown once, to the manager, to pass on in person. It is never stored readable.
  app.post('/v1/admin/staff', async (req) => {
    const b = z.object({ name: Name, site: SiteCode, role: Role }).strict().parse(req.body);
    return asAdmin(req, async (c) => createStaff(c, cfg.PIN_PEPPER, b.name, b.site, b.role));
  });

  app.post('/v1/admin/staff/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const b = z.object({ active: z.boolean().optional(), resetPin: z.boolean().optional(), name: Name.optional() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      if (b.active !== undefined || b.name) {
        await c.query(`update staff set active = coalesce($2, active), display_name = coalesce($3, display_name) where id = $1`, [id, b.active ?? null, b.name ?? null]);
      }
      if (b.resetPin) {
        const { keyedHash } = await import('../lib/secrets.js');
        const { randomInt } = await import('node:crypto');
        for (let i = 0; i < 20; i++) {
          const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
          const clash = await c.query('select 1 from staff where pin_lookup = $1', [keyedHash(cfg.PIN_PEPPER, pin)]);
          if (clash.rowCount) continue;
          await c.query('update staff set pin_lookup = $2 where id = $1', [id, keyedHash(cfg.PIN_PEPPER, pin)]);
          return { pin };
        }
        throw new HttpError(500, 'server_error', 'Could not find a free PIN');
      }
      return { ok: true };
    });
  });

  app.post('/v1/admin/staff/:id/sites/:site', async (req) => {
    const { id, site } = z.object({ id: z.coerce.number().int().positive(), site: SiteCode }).parse(req.params);
    const b = z.object({ role: Role.nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      if (b.role === null) {
        await c.query(`delete from staff_site where staff_id = $1 and site_id = (select id from site where code = $2)`, [id, site]);
      } else {
        await c.query(`insert into staff_site (staff_id, site_id, role) select $1, id, $3 from site where code = $2
                       on conflict (staff_id, site_id) do update set role = excluded.role`, [id, site, b.role]);
      }
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ tills, screens and hubs

  app.get('/v1/admin/devices', async (req) => asAdmin(req, async (c) => ({
    devices: (await c.query(
      `select d.id, s.code as site, d.name, d.kind, d.station, d.created_at, d.enrolled_at, d.revoked_at, d.last_seen_at, d.receipt_printer_id, d.dojo_terminal_id,
              (d.enrolled_at is null and d.enrol_expires_at > now()) as code_waiting
         from device d join site s on s.id = d.site_id order by s.name, d.kind, d.name`)).rows,
  })));

  // Returns a one-time code (15 minutes) to type in on the new till, screen or hub.
  app.post('/v1/admin/devices', async (req) => {
    const b = z.object({ site: SiteCode, name: Name, kind: z.enum(['till', 'kitchen', 'bar', 'hub']) }).strict().parse(req.body);
    return asAdmin(req, async (c) => createDevice(c, cfg.DEVICE_TOKEN_PEPPER, b.site, b.name,
      b.kind === 'kitchen' || b.kind === 'bar' ? b.kind : null, b.kind === 'hub'));
  });

  app.post('/v1/admin/devices/:id', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const b = z.object({
      receiptPrinterId: z.uuid().nullable().optional(),
      dojoTerminalId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).nullable().optional(),
    }).strict().refine((v) => v.receiptPrinterId !== undefined || v.dojoTerminalId !== undefined, 'nothing to change').parse(req.body);
    return asAdmin(req, async (c) => {
      // The printer must be a receipt printer at the same site as the till.
      if (b.receiptPrinterId) {
        const ok = await c.query(`select 1 from printer p join device d on d.site_id = p.site_id
                                   where p.id = $1 and d.id = $2 and p.station = 'receipt'`, [b.receiptPrinterId, id]);
        if (!ok.rowCount) throw new HttpError(409, 'not_allowed', 'Choose a receipt printer at the same site');
      }
      if (b.dojoTerminalId) {
        // Only card machines that really exist on Innventure's Dojo account, and only on tills.
        if (!dojo) throw new HttpError(503, 'card_not_configured', 'Dojo is not connected yet');
        if (!(await dojo.terminals()).some((t) => t.id === b.dojoTerminalId)) {
          throw new HttpError(409, 'not_allowed', 'That card machine is not on the Dojo account');
        }
        const kind = await c.query(`select kind from device where id = $1`, [id]);
        if (kind.rows[0]?.kind !== 'till') throw new HttpError(409, 'not_allowed', 'Card machines can only be linked to tills');
      }
      if (b.receiptPrinterId !== undefined) await c.query(`update device set receipt_printer_id = $2 where id = $1`, [id, b.receiptPrinterId]);
      if (b.dojoTerminalId !== undefined) await c.query(`update device set dojo_terminal_id = $2 where id = $1`, [id, b.dojoTerminalId]);
      return { ok: true };
    });
  });

  // Discount rules: what tills may give, how much, and who may give it.
  const RuleBody = z.object({
    name: z.string().trim().min(2).max(40),
    kind: z.enum(['percent', 'amount', 'comp']),
    scope: z.enum(['line', 'bill']),
    percentBp: z.number().int().min(1).max(10000).nullable(),
    open: z.boolean(),
    maxBp: z.number().int().min(1).max(10000).nullable(),
    maxPence: z.number().int().min(1).max(100000).nullable(),
    minRole: z.enum(['team', 'supervisor', 'manager']),
    needsNote: z.boolean(),
    active: z.boolean(),
  }).strict();

  app.get('/v1/admin/discounts', async (req) => asAdmin(req, async (c) => ({
    rules: (await c.query(`select id, code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, sort
                             from discount_rule order by sort, name`)).rows,
  })));

  app.post('/v1/admin/discounts', async (req) => {
    const b = RuleBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const code = b.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 14) + '_' + Math.random().toString(36).slice(2, 6).toUpperCase();
      const r = await c.query(
        `insert into discount_rule (code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, sort)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, (select coalesce(max(sort), 0) + 10 from discount_rule)) returning id`,
        [code.replace(/^_/, 'D'), b.name, b.kind, b.kind === 'comp' ? 'line' : b.scope, b.kind === 'percent' && !b.open ? b.percentBp : null,
         b.kind === 'amount' || (b.kind === 'percent' && b.open), b.kind === 'percent' && b.open ? b.maxBp : null, b.kind === 'amount' ? b.maxPence : null,
         b.minRole, b.needsNote, b.active]);
      return { id: r.rows[0].id };
    });
  });

  app.post('/v1/admin/discounts/:id', async (req) => {
    const id = z.coerce.number().int().min(1).parse((req.params as { id: string }).id);
    const b = RuleBody.omit({ kind: true, scope: true }).parse(req.body);
    return asAdmin(req, async (c) => {
      const cur = (await c.query<{ kind: string }>(`select kind from discount_rule where id = $1`, [id])).rows[0];
      if (!cur) throw new HttpError(404, 'not_found', 'Discount not found');
      await c.query(
        `update discount_rule set name = $2, percent_bp = $3, open = $4, max_bp = $5, max_pence = $6, min_role = $7, needs_note = $8, active = $9
          where id = $1`,
        [id, b.name, cur.kind === 'percent' && !b.open ? b.percentBp : null, cur.kind === 'amount' || (cur.kind === 'percent' && b.open),
         cur.kind === 'percent' && b.open ? b.maxBp : null, cur.kind === 'amount' ? b.maxPence : null, b.minRole, b.needsNote, b.active]);
      return { ok: true };
    });
  });

  // Card machines on Innventure's Dojo account, for linking to tills.
  app.get('/v1/admin/dojo/terminals', async (req) => asAdmin(req, async () => {
    if (!dojo) return { connected: false, terminals: [] };
    return { connected: true, terminals: await dojo.terminals() };
  }));

  app.post('/v1/admin/devices/:id/revoke', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update device set revoked_at = now() where id = $1 and revoked_at is null`, [id]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'No such active device');
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ printers

  app.get('/v1/admin/printers', async (req) => asAdmin(req, async (c) => ({
    printers: (await c.query(
      `select p.id, s.code as site, p.name, p.station, host(p.host) as host, p.port, p.language, p.columns, p.model, p.active,
              (select status from print_job j where j.printer_id = p.id order by j.id desc limit 1) as last_status,
              (select error from print_job j where j.printer_id = p.id and j.error is not null order by j.id desc limit 1) as last_error
         from printer p join site s on s.id = p.site_id order by s.name, p.name`)).rows,
  })));

  const PrinterBody = z.object({
    site: SiteCode, name: z.string().trim().min(1).max(40), station: z.enum(['kitchen', 'bar', 'receipt']),
    host: z.ipv4(), port: z.number().int().min(9100).max(9109).default(9100),
    type: z.enum(['thermal', 'impact']), columns: z.number().int().min(24).max(64).optional(), model: z.string().trim().max(60).nullable().default(null),
  }).strict();

  app.post('/v1/admin/printers', async (req) => {
    const b = PrinterBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const { rows } = await c.query(
        `insert into printer (site_id, name, station, host, port, language, columns, model)
         select id, $2, $3, $4::inet, $5, $6, $7, $8 from site where code = $1 returning id`,
        [b.site, b.name, b.station, b.host, b.port, b.type === 'impact' ? 'escpos-impact' : 'escpos',
         b.columns ?? (b.type === 'impact' ? 40 : 48), b.model]);
      return { id: rows[0]?.id };
    });
  });

  app.post('/v1/admin/printers/:id', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const b = z.object({ active: z.boolean() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      await c.query(`update printer set active = $2 where id = $1`, [id, b.active]);
      return { ok: true };
    });
  });

  app.post('/v1/admin/printers/:id/test', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    return asAdmin(req, async (c) => {
      const p = (await c.query<{ site_id: number; name: string; station: string; language: 'escpos' | 'escpos-impact'; columns: number }>(
        `select site_id, name, station, language, columns from printer where id = $1`, [id])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'No such printer');
      const body = testTicket({ table: '', server: '', at: new Date(), station: p.station, language: p.language, columns: p.columns }, p.name);
      await c.query(`insert into print_job (site_id, printer_id, kind, body) values ($1, $2, 'test', $3)`, [p.site_id, id, body]);
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ journal

  app.get('/v1/admin/journal', async (req) => {
    const q = z.object({ before: z.coerce.number().int().positive().optional(), event: z.string().max(40).optional() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      entries: (await c.query(
        `select j.seq, j.at, s.code as site, j.event, j.data, st.display_name as staff, ap.display_name as approver,
                a.display_name as manager
           from journal j left join site s on s.id = j.site_id left join staff st on st.id = j.actor_staff_id
           left join staff ap on ap.id = j.approver_staff_id left join admin_user a on a.id = (j.data->>'admin')::bigint
          where ($1::bigint is null or j.seq < $1) and ($2::text is null or j.event like $2 || '%')
          order by j.seq desc limit 100`, [q.before ?? null, q.event ?? null])).rows,
    }));
  });
}
