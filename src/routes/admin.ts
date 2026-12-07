import { sendClockEvents, sendDemand, type Workforce } from '../integrations/workforce.js';
import { sendQueuedSales, syncAllergens, type IndiCater } from '../integrations/indicater.js';
import type { Dojo } from '../payments/dojo.js';
import type { Leat } from '../integrations/leat.js';
// Home Office back office. Every change goes through the database as the signed-in manager,
// whose session the database itself checks; see migration 006.
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { createDevice, createStaff } from '../admin.js';
import type { Config } from '../config.js';
import { applyPlan, buildPlan } from '../import/tevalis.js';
import { parseDojoCsv } from '../import/dojo-csv.js';
import { HttpError } from '../lib/errors.js';
import { testTicket } from '../print/tickets.js';
import { ipOnly } from './auth.js';
import { type Candidate, MAX_MENU_CHARS, matchMenu, parseMenu } from '../menus/menu-import.js';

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

export async function adminRoutes(app: FastifyInstance, opts: { cfg: Config; pool: pg.Pool; dojo: Dojo | null; indicater: IndiCater | null; workforce: Workforce | null; leat?: Leat | null }) {
  const { cfg, pool, dojo, indicater, workforce } = opts;
  const leat = opts.leat ?? null;
  const secure = cfg.NODE_ENV === 'production';
  const setCookie = (reply: FastifyReply, token: string, maxAge: number) =>
    reply.header('set-cookie', `${COOKIE}=${token}; Path=/v1/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);

  // Cross-site requests cannot set this header, and the cookie is SameSite=Strict as well.
  // Then, before the request body is even read: everything except signing in needs a signed-in
  // manager. Nobody outside can make the server parse a large upload or call another system.
  const OPEN = new Set(['/v1/admin/state', '/v1/admin/setup', '/v1/admin/login', '/v1/admin/logout']);
  app.addHook('onRequest', async (req) => {
    if (req.method !== 'GET' && req.headers['x-epos-admin'] !== '1') throw new HttpError(403, 'forbidden', 'Not allowed');
    if (!OPEN.has(req.routeOptions.url ?? '')) await asAdmin(req, async () => null);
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

  app.post('/v1/admin/setup', { config: { rateLimit: { max: 5 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute', keyGenerator: ipOnly } } }, async (req) => {
    const b = z.object({ code: z.string().max(200), email: Email, name: Name, password: Password }).strict().parse(req.body);
    const expected = Buffer.from(cfg.ADMIN_SETUP_CODE ?? '');
    const given = Buffer.from(b.code);
    if (!cfg.ADMIN_SETUP_CODE || expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw new HttpError(403, 'bad_code', 'That set-up code is not right');
    }
    await pool.query('select admin_setup($1, $2, $3)', [b.email, b.name, b.password]);
    return { ok: true };
  });

  app.post('/v1/admin/login', { config: { rateLimit: { max: 10 * cfg.RATE_LIMIT_SCALE, timeWindow: '1 minute', keyGenerator: ipOnly } } }, async (req, reply) => {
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
    sites: (await c.query(`select id, code, name, site_type, service_charge_bp, float_pence, till_layout_id, active, legal_name, address, phone, vat_number, receipt_footer,
                                  challenge25, service_removal_pin,
                                  (select coalesce(json_agg(json_build_object('dow', h.dow, 'opens', to_char(h.opens, 'HH24:MI'), 'closes', to_char(h.closes, 'HH24:MI')) order by h.dow), '[]')
                                     from site_licence_hours h where h.site_id = site.id) as licence_hours,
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
      challenge25: z.boolean().optional(),
      serviceRemovalPin: z.boolean().optional(),
    }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      await c.query(`update site set legal_name = $2, address = $3, phone = $4, vat_number = $5, receipt_footer = $6, service_charge_bp = $7 where code = $1`,
        [code, b.legalName, b.address, b.phone, b.vatNumber, b.receiptFooter, Math.round(b.serviceChargePercent * 100)]);
      if (b.floatPence !== undefined) await c.query(`update site set float_pence = $2 where code = $1`, [code, b.floatPence]);
      if (b.challenge25 !== undefined) await c.query(`update site set challenge25 = $2 where code = $1`, [code, b.challenge25]);
      if (b.serviceRemovalPin !== undefined) await c.query(`update site set service_removal_pin = $2 where code = $1`, [code, b.serviceRemovalPin]);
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
                p.service_charge_exempt, p.sold_by_weight, p.active, vc.code as vat, p.alcohol, p.demand_count,
                p.open_price, p.open_price_max_pence, p.accommodation,
                (select code from vat_code where id = p.takeaway_vat_code_id) as takeaway_vat,
                coalesce((select array_agg(group_id order by sort, group_id) from product_modifier_group where product_id = p.id), '{}') as modifier_groups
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
    alcohol: z.boolean().optional(),
    takeawayVat: z.enum(['STD', 'ZERO', 'NA', 'RED']).nullable().optional(),
    demandCount: z.enum(['auto', 'plate', 'glass', 'none']).optional(),
    openPrice: z.boolean().optional(),
    openPriceMaxPence: z.number().int().min(1).max(1_000_000).nullable().optional(),
    accommodation: z.boolean().optional(),
    modifierGroups: z.array(z.number().int().positive()).max(10).optional(),
  }).strict();

  /** Alcohol flag, takeaway VAT and options: set only when sent, so older screens leave them alone. */
  async function productExtras(c: pg.PoolClient, plu: number, b: z.infer<typeof ProductBody>) {
    if (b.alcohol !== undefined || b.takeawayVat !== undefined) {
      await c.query(`update product set alcohol = coalesce($2, alcohol),
                            takeaway_vat_code_id = case when $3 then (select id from vat_code where code = $4) else takeaway_vat_code_id end
                      where plu = $1`, [plu, b.alcohol ?? null, b.takeawayVat !== undefined, b.takeawayVat ?? null]);
    }
    if (b.demandCount !== undefined) await c.query(`update product set demand_count = $2 where plu = $1`, [plu, b.demandCount]);
    if (b.openPrice !== undefined || b.accommodation !== undefined) {
      if (b.openPrice && !b.openPriceMaxPence) throw new HttpError(400, 'bad_request', 'Set the most the typed price can be');
      await c.query(`update product set open_price = coalesce($2, open_price), open_price_max_pence = case when $2 is null then open_price_max_pence when $2 then $3 else null end,
                            accommodation = coalesce($4, accommodation) where plu = $1`,
        [plu, b.openPrice ?? null, b.openPriceMaxPence ?? null, b.accommodation ?? null]);
    }
    if (b.modifierGroups !== undefined) {
      const id = (await c.query<{ id: string }>(`select id from product where plu = $1`, [plu])).rows[0]!.id;
      await c.query(`delete from product_modifier_group where product_id = $1 and not (group_id = any($2::int[]))`, [id, b.modifierGroups]);
      for (const [i, g] of b.modifierGroups.entries()) {
        await c.query(`insert into product_modifier_group (product_id, group_id, sort) values ($1, $2, $3)
                       on conflict (product_id, group_id) do nothing`, [id, g, i]);
      }
    }
  }

  app.post('/v1/admin/products', async (req) => {
    const b = ProductBody.extend({ plu: z.number().int().min(1).max(999_999_999) }).parse(req.body);
    return asAdmin(req, async (c) => {
      await c.query(
        `insert into product (plu, name, category, vat_code_id, default_course, station, master_price_pence, service_charge_exempt, active, measure)
         select $1, $2, $3, id, $5, $6, $7, $8, $9, $10 from vat_code where code = $4`,
        [b.plu, b.name, b.category ?? null, b.vat, b.course, b.station, b.masterPricePence, b.serviceChargeExempt, b.active, b.measure || null]);
      await productExtras(c, b.plu, b);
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
      await productExtras(c, plu, b);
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
          const { storeSitePins } = await import('../lib/secrets.js');
          await storeSitePins(c, cfg.PIN_PEPPER, id, pin);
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
      `select d.id, s.code as site, d.name, d.kind, d.station, d.created_at, d.enrolled_at, d.revoked_at, d.last_seen_at, d.receipt_printer_id, d.dojo_terminal_id, d.training,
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
      training: z.boolean().optional(),
    }).strict().refine((v) => v.receiptPrinterId !== undefined || v.dojoTerminalId !== undefined || v.training !== undefined, 'nothing to change').parse(req.body);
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
      if (b.training !== undefined) {
        // Switching a till in or out of training with bills open on it would mix real and practice sales.
        const open = await c.query<{ open: boolean }>(`select device_has_open_bills($1) as open`, [id]);
        if (open.rows[0]?.open) throw new HttpError(409, 'not_allowed', 'Close the bills open on this till first');
        await c.query(`update device set training = $2 where id = $1 and kind = 'till'`, [id, b.training]);
      }
      return { ok: true };
    });
  });

  // Price list for the shop's scale software: every item a site sells by weight, with the
  // price per kg the till charges, so the scale and the till can be kept the same.
  app.get('/v1/admin/scale-prices/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    return asAdmin(req, async (c) => ({
      items: (await c.query(
        `select p.plu, coalesce(sp.name_override, p.name) as name, coalesce(sp.price_pence, p.master_price_pence) as per_kg_pence
           from site_product sp join product p on p.id = sp.product_id join site s on s.id = sp.site_id
          where s.code = $1 and sp.available and p.active and p.sold_by_weight order by p.plu`, [code])).rows,
    }));
  });

  // ---------------------------------------------------------------- Workforce

  app.get('/v1/admin/workforce', async (req) => asAdmin(req, async (c) => {
    let users: { id: number; name: string; employeeId: string | null; active: boolean }[] = [];
    let teams: { id: number; name: string; locationId: number | null }[] = [];
    let locations: { id: number; name: string }[] = [];
    let error: string | null = null;
    if (workforce) { try { [users, teams, locations] = await Promise.all([workforce.users(), workforce.teams(), workforce.locations()]); } catch (e) { error = e instanceof Error ? e.message : String(e); } }
    return {
      connected: !!workforce, error, users: users.filter((u) => u.active), teams, locations,
      demand: (await c.query(
        `select s.code, s.name, s.workforce_location_id,
                (select count(*)::int from workforce_stream w where w.site_id = s.id) as streams,
                (select count(*)::int from workforce_demand_day d where d.site_id = s.id and d.hash is not null) as days_sent,
                (select count(*)::int from workforce_demand_day d where d.site_id = s.id and d.hash is null) as days_waiting,
                (select max(sent_at) from workforce_demand_day d where d.site_id = s.id) as last_sent,
                (select last_error from workforce_demand_day d where d.site_id = s.id and last_error is not null order by day desc limit 1) as last_error
           from site s order by s.name`)).rows,
      staff: (await c.query(
        `select st.id, st.display_name, st.workforce_user_id,
                coalesce(string_agg(s.code, ', ' order by s.code), '') as sites
           from staff st left join staff_site ss on ss.staff_id = st.id left join site s on s.id = ss.site_id
          where st.active group by st.id order by st.display_name`)).rows,
      sites: (await c.query(`select code, name, workforce_team_id from site order by name`)).rows,
      counts: (await c.query(`select status, count(*)::int as n from clock_event group by status`)).rows,
      problems: (await c.query(
        `select e.id, st.display_name as staff, s.code as site, e.kind, e.at, e.status, e.attempts, e.last_error
           from clock_event e join staff st on st.id = e.staff_id join site s on s.id = e.site_id
          where e.last_error is not null and e.status in ('pending', 'failed') order by e.at desc limit 30`)).rows,
    };
  }));

  app.post('/v1/admin/workforce/staff/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const b = z.object({ userId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const taken = b.userId ? (await c.query(`select display_name from staff where workforce_user_id = $1 and id <> $2`, [b.userId, id])).rows[0] : null;
      if (taken) throw new HttpError(409, 'not_allowed', `That Workforce user is already linked to ${taken.display_name}`);
      const r = await c.query(`update staff set workforce_user_id = $2 where id = $1`, [id, b.userId]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Staff member not found');
      return { ok: true };
    });
  });

  // Links unlinked staff to the Workforce user with exactly the same name (only when it is unique).
  app.post('/v1/admin/workforce/match', async (req) => {
    if (!workforce) throw new HttpError(503, 'not_configured', 'Workforce is not connected yet');
    const users = (await workforce.users()).filter((u) => u.active);
    return asAdmin(req, async (c) => {
      const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
      const byName = new Map<string, number[]>();
      for (const u of users) byName.set(norm(u.name), [...(byName.get(norm(u.name)) ?? []), u.id]);
      const linked = new Set((await c.query<{ workforce_user_id: number }>(`select workforce_user_id from staff where workforce_user_id is not null`)).rows.map((r) => r.workforce_user_id));
      const staff = (await c.query<{ id: number; display_name: string }>(`select id, display_name from staff where active and workforce_user_id is null`)).rows;
      const staffNames = new Map<string, number>();
      for (const s of staff) staffNames.set(norm(s.display_name), (staffNames.get(norm(s.display_name)) ?? 0) + 1);
      let matched = 0;
      for (const s of staff) {
        const ids = byName.get(norm(s.display_name)) ?? [];
        if (ids.length !== 1 || staffNames.get(norm(s.display_name)) !== 1 || linked.has(ids[0]!)) continue;
        await c.query(`update staff set workforce_user_id = $2 where id = $1`, [s.id, ids[0]]);
        linked.add(ids[0]!);
        matched++;
      }
      return { matched, left: staff.length - matched };
    });
  });

  app.post('/v1/admin/workforce/sites/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.object({ teamId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update site set workforce_team_id = $2 where code = $1`, [code, b.teamId]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Site not found');
      return { ok: true };
    });
  });

  // Demand data for scheduling: which Workforce location each site is.
  app.post('/v1/admin/workforce/sites/:code/location', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.object({ locationId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update site set workforce_location_id = $2 where code = $1`, [code, b.locationId]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Site not found');
      return { ok: true };
    });
  });

  // Sends past days too (up to 26 weeks), so Workforce has history to forecast from.
  app.post('/v1/admin/workforce/demand/backfill', async (req) => {
    const b = z.object({ days: z.number().int().min(1).max(182) }).strict().parse(req.body);
    const n = await asAdmin(req, async (c) => (await c.query(
      `insert into workforce_demand_day (site_id, day)
       select s.id, d::date from site s, generate_series((now() at time zone 'Europe/London')::date - $1, (now() at time zone 'Europe/London')::date - 2, interval '1 day') d
        where s.workforce_location_id is not null
       on conflict (site_id, day) do update set hash = null`, [b.days])).rowCount ?? 0);
    return { queued: n };
  });

  app.post('/v1/admin/workforce/demand/send', async (req) => {
    await asAdmin(req, async () => null);
    if (!workforce) throw new HttpError(503, 'not_configured', 'Workforce is not connected yet');
    return { sent: await sendDemand(pool, workforce, req.log) };
  });

  app.post('/v1/admin/workforce/retry', async (req) => {
    await asAdmin(req, (c) => c.query(`update clock_event set status = 'pending', attempts = 0, next_at = now() where status in ('pending', 'failed')`));
    if (!workforce) throw new HttpError(503, 'not_configured', 'Workforce is not connected yet');
    return { sent: await sendClockEvents(pool, workforce, req.log, 500) };
  });

  // ---------------------------------------------------------------- IndiCater

  app.get('/v1/admin/indicater', async (req) => asAdmin(req, async (c) => {
    let outlets: { id: number; name: string; reference: string | null }[] = [];
    let error: string | null = null;
    if (indicater) { try { outlets = await indicater.outlets(); } catch (e) { error = e instanceof Error ? e.message : String(e); } }
    return {
      connected: !!indicater, error, outlets,
      sites: (await c.query(`select code, name, indicater_outlet_id from site order by name`)).rows,
      counts: (await c.query(`select status, count(*)::int as n from indicater_outbox group by status`)).rows,
      problems: (await c.query(
        `select b.order_id, s.code as site, b.status, b.attempts, b.last_error, b.created_at
           from indicater_outbox b join site s on s.id = b.site_id
          where b.last_error is not null and b.status in ('pending', 'failed') order by b.created_at desc limit 20`)).rows,
      allergens: (await c.query(`select value, updated_at from integration_state where name = 'indicater.allergens'`)).rows[0] ?? null,
      allergenCount: (await c.query(`select count(*)::int as n from product_allergen`)).rows[0].n,
    };
  }));

  app.post('/v1/admin/indicater/sites/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.object({ outletId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update site set indicater_outlet_id = $2 where code = $1`, [code, b.outletId]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Site not found');
      // Bills waiting only for the link go straight away.
      await c.query(`update indicater_outbox set next_at = now() where status = 'pending' and site_id = (select id from site where code = $1)`, [code]);
      return { ok: true };
    });
  });

  // Try failed bills again now, and send what is waiting.
  app.post('/v1/admin/indicater/retry', async (req) => {
    await asAdmin(req, (c) => c.query(`update indicater_outbox set status = 'pending', attempts = 0, next_at = now() where status in ('failed', 'pending')`));
    if (!indicater) throw new HttpError(503, 'not_configured', 'IndiCater is not connected yet');
    return { sent: await sendQueuedSales(pool, indicater, req.log, 200) };
  });

  app.post('/v1/admin/indicater/allergens', async (req) => {
    await asAdmin(req, async () => null);
    if (!indicater) throw new HttpError(503, 'not_configured', 'IndiCater is not connected yet');
    return { dishes: await syncAllergens(pool, indicater, true) };
  });

  // ---------------------------------------------------------------- table plans

  const TableIn = z.object({
    id: z.number().int().positive().optional(),
    label: z.string().trim().min(1).max(20),
    seats: z.number().int().min(1).max(40),
    shape: z.enum(['square', 'round', 'rect']),
    x: z.number().int().min(0).max(99), y: z.number().int().min(0).max(99),
    w: z.number().int().min(3).max(40), h: z.number().int().min(3).max(40),
  }).strict();
  const PlanIn = z.object({
    areas: z.array(z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(30),
      tables: z.array(TableIn).max(200),
    }).strict()).max(20),
  }).strict();

  async function loadPlan(c: pg.PoolClient, code: string) {
    const site = (await c.query<{ id: number }>(`select id from site where code = $1`, [code])).rows[0];
    if (!site) throw new HttpError(404, 'not_found', 'Site not found');
    const areas = (await c.query(`select id, name from floor_area where site_id = $1 and active order by sort, id`, [site.id])).rows;
    const tables = (await c.query(`select id, area_id, label, seats, shape, x, y, w, h from dining_table where site_id = $1 and active order by label`, [site.id])).rows;
    return { site: site.id, areas: areas.map((a) => ({ ...a, tables: tables.filter((t) => t.area_id === a.id).map(({ area_id: _a, ...t }) => t) })) };
  }

  app.get('/v1/admin/floor/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    return asAdmin(req, (c) => loadPlan(c, code));
  });

  // Saves the whole plan for a site. Tables and areas left out are switched off, never deleted,
  // so old bills still make sense.
  app.post('/v1/admin/floor/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = PlanIn.parse(req.body);
    const labels = b.areas.flatMap((a) => a.tables.map((t) => t.label.toLowerCase()));
    if (new Set(labels).size !== labels.length) throw new HttpError(400, 'bad_request', 'Two tables have the same name');
    return asAdmin(req, async (c) => {
      const { site } = await loadPlan(c, code);
      const keepAreas: number[] = [];
      const keepTables: number[] = [];
      // Switch off tables first so names can be reused across areas.
      const incomingIds = b.areas.flatMap((a) => a.tables.map((t) => t.id).filter(Boolean)) as number[];
      await c.query(`update dining_table set active = false where site_id = $1 and active and not (id = any($2))`, [site, incomingIds]);
      for (const [i, a] of b.areas.entries()) {
        let areaId = a.id;
        if (areaId) {
          const r = await c.query(`update floor_area set name = $3, sort = $4, active = true where id = $1 and site_id = $2`, [areaId, site, a.name, i]);
          if (!r.rowCount) throw new HttpError(404, 'not_found', 'Area not found');
        } else {
          areaId = (await c.query<{ id: number }>(`insert into floor_area (site_id, name, sort) values ($1, $2, $3) returning id`, [site, a.name, i])).rows[0]!.id;
        }
        keepAreas.push(areaId);
        for (const t of a.tables) {
          if (t.id) {
            const r = await c.query(
              `update dining_table set area_id = $3, label = $4, seats = $5, shape = $6, x = $7, y = $8, w = $9, h = $10, active = true
                where id = $1 and site_id = $2`, [t.id, site, areaId, t.label, t.seats, t.shape, t.x, t.y, t.w, t.h]);
            if (!r.rowCount) throw new HttpError(404, 'not_found', 'Table not found');
            keepTables.push(t.id);
          } else {
            keepTables.push((await c.query<{ id: number }>(
              `insert into dining_table (site_id, area_id, label, seats, shape, x, y, w, h) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
              [site, areaId, t.label, t.seats, t.shape, t.x, t.y, t.w, t.h])).rows[0]!.id);
          }
        }
      }
      await c.query(`update floor_area set active = false where site_id = $1 and active and not (id = any($2))`, [site, keepAreas]);
      return loadPlan(c, code);
    });
  });

  // ---------------------------------------------------------------- till layouts

  const Colour = z.string().regex(/^#[0-9a-f]{6}$/).nullable();
  const LayoutIn = z.object({
    name: z.string().trim().min(2).max(40),
    cols: z.number().int().min(3).max(8),
    rows: z.number().int().min(3).max(8),
    pages: z.array(z.object({
      name: z.string().trim().min(1).max(20),
      section: z.string().trim().min(1).max(20).nullable().optional(),
      colour: Colour,
      buttons: z.array(z.object({
        pos: z.number().int().min(0).max(63),
        plu: z.number().int().positive(),
        label: z.string().trim().min(1).max(24).nullable(),
        colour: Colour,
      }).strict()).max(64),
    }).strict()).max(20),
  }).strict();

  async function loadLayout(c: pg.PoolClient, id: number) {
    const l = (await c.query(`select id, name, cols, rows, updated_at from till_layout where id = $1`, [id])).rows[0];
    if (!l) throw new HttpError(404, 'not_found', 'Layout not found');
    const pages = (await c.query(
      `select p.id, p.name, p.section, p.colour, coalesce(json_agg(json_build_object('pos', b.pos, 'plu', b.plu, 'label', b.label, 'colour', b.colour,
                'name', (select name from product where plu = b.plu)) order by b.pos) filter (where b.id is not null), '[]') as buttons
         from till_layout_page p left join till_layout_button b on b.page_id = p.id
        where p.layout_id = $1 group by p.id order by p.sort, p.id`, [id])).rows;
    const sites = (await c.query(`select code from site where till_layout_id = $1 order by name`, [id])).rows.map((r) => r.code);
    return { ...l, pages, sites };
  }

  app.get('/v1/admin/layouts', async (req) => asAdmin(req, async (c) => ({
    layouts: (await c.query(
      `select l.id, l.name, l.cols, l.rows, l.updated_at,
              (select count(*) from till_layout_page p where p.layout_id = l.id)::int as pages,
              (select coalesce(array_agg(s.code order by s.name), '{}') from site s where s.till_layout_id = l.id) as sites
         from till_layout l order by l.name`)).rows,
  })));

  app.get('/v1/admin/layouts/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    return asAdmin(req, (c) => loadLayout(c, id));
  });

  // A new layout: empty, a copy of another, or built from a site's products by course and category.
  app.post('/v1/admin/layouts', async (req) => {
    const b = z.object({
      name: z.string().trim().min(2).max(40),
      copyFrom: z.number().int().positive().optional(),
      fromSite: SiteCode.optional(),
    }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const id = (await c.query<{ id: number }>(`insert into till_layout (name) values ($1) returning id`, [b.name])).rows[0]!.id;
      if (b.copyFrom) {
        const src = await loadLayout(c, b.copyFrom);
        await c.query(`update till_layout set cols = $2, rows = $3 where id = $1`, [id, src.cols, src.rows]);
        for (const [i, p] of (src.pages as { name: string; section: string | null; colour: string | null; buttons: { pos: number; plu: number; label: string | null; colour: string | null }[] }[]).entries()) {
          const pid = (await c.query<{ id: number }>(`insert into till_layout_page (layout_id, name, section, colour, sort) values ($1, $2, $3, $4, $5) returning id`, [id, p.name, p.section, p.colour, i])).rows[0]!.id;
          for (const x of p.buttons) await c.query(`insert into till_layout_button (page_id, pos, plu, label, colour) values ($1, $2, $3, $4, $5)`, [pid, x.pos, x.plu, x.label, x.colour]);
        }
      } else if (b.fromSite) {
        // One page per category, in course order, one button per product (sizes share one).
        // Sections: Drink for drinks, Accommodation for rooms, Food for the rest.
        const rows = (await c.query<{ category: string; plu: number; name: string; measure: string | null; course: string; accommodation: boolean }>(
          `select coalesce(p.category, 'Other') as category, p.plu, p.name, p.measure, p.default_course as course, p.accommodation
             from site_product sp join product p on p.id = sp.product_id join site s on s.id = sp.site_id
            where s.code = $1 and sp.available and p.active
            order by p.accommodation, array_position(array['small','large','dessert','none','drinks'], p.default_course::text), p.category nulls last, p.name`, [b.fromSite])).rows;
        const byCat = new Map<string, number[]>();
        const sectionOf = new Map<string, string>();
        const seen = new Set<string>();
        for (const r of rows) {
          if (!sectionOf.has(r.category)) sectionOf.set(r.category, r.accommodation ? 'Accommodation' : r.course === 'drinks' ? 'Drink' : 'Food');
          const base = (r.measure && r.name.endsWith(` ${r.measure}`) ? r.name.slice(0, -r.measure.length - 1) : r.name).toLowerCase();
          const k = `${r.category}|${base}`;
          if (seen.has(k)) continue;
          seen.add(k);
          byCat.set(r.category, [...(byCat.get(r.category) ?? []), r.plu]);
        }
        let sort = 0;
        for (const [cat, plus] of byCat) {
          for (let start = 0; start < plus.length && sort < 20; start += 25) {
            const pid = (await c.query<{ id: number }>(`insert into till_layout_page (layout_id, name, section, sort) values ($1, $2, $3, $4) returning id`,
              [id, (start ? `${cat} ${start / 25 + 1}` : cat).slice(0, 20), sectionOf.get(cat) ?? 'Food', sort++])).rows[0]!.id;
            for (const [i, plu] of plus.slice(start, start + 25).entries()) {
              await c.query(`insert into till_layout_button (page_id, pos, plu) values ($1, $2, $3)`, [pid, i, plu]);
            }
          }
        }
      }
      await c.query(`update till_layout set updated_at = now() where id = $1`, [id]);
      return loadLayout(c, id);
    });
  });

  // Reads a menu's text (the file is read in the browser) and matches each item to what the site sells.
  // Nothing is saved: the result is reviewed and then saved as a normal layout.
  app.post('/v1/admin/layouts/menu-match', { bodyLimit: 512 * 1024 }, async (req) => {
    const b = z.object({ site: SiteCode, text: z.string().min(1).max(MAX_MENU_CHARS) }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const s = (await c.query(`select id from site where code = $1`, [b.site])).rows[0];
      if (!s) throw new HttpError(404, 'not_found', 'Site not found');
      const products = (await c.query<{ plu: number; name: string; price: number; measure: string | null; category: string | null }>(
        `select p.plu, coalesce(sp.name_override, p.name) as name, coalesce(sp.price_pence, p.master_price_pence) as price, p.measure, p.category
           from site_product sp join product p on p.id = sp.product_id
          where sp.site_id = $1 and sp.available and p.active order by p.name, p.plu`, [s.id])).rows.map((r): Candidate => ({
        plu: r.plu, name: r.name, pricePence: r.price, category: r.category,
        group: r.measure && r.name.endsWith(` ${r.measure}`) ? r.name.slice(0, -r.measure.length - 1) : r.name,
      }));
      const sections = parseMenu(b.text);
      return { sections: matchMenu(sections, products), products: products.length };
    });
  });

  // Saves a layout in full: its pages and every button on them.
  app.post('/v1/admin/layouts/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const b = LayoutIn.parse(req.body);
    for (const p of b.pages) {
      if (new Set(p.buttons.map((x) => x.pos)).size !== p.buttons.length) throw new HttpError(400, 'bad_request', `Two buttons share a place on ${p.name}`);
      if (p.buttons.some((x) => x.pos >= b.cols * b.rows)) throw new HttpError(400, 'bad_request', `A button on ${p.name} is off the grid; make the grid bigger or move it`);
    }
    return asAdmin(req, async (c) => {
      const plus = [...new Set(b.pages.flatMap((p) => p.buttons.map((x) => x.plu)))];
      const known = new Set((await c.query<{ plu: number }>(`select plu from product where plu = any($1)`, [plus])).rows.map((r) => r.plu));
      const missing = plus.filter((p) => !known.has(p));
      if (missing.length) throw new HttpError(400, 'bad_request', `No product with PLU ${missing.slice(0, 5).join(', ')}`);
      const r = await c.query(`update till_layout set name = $2, cols = $3, rows = $4 where id = $1`, [id, b.name, b.cols, b.rows]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Layout not found');
      await c.query(`delete from till_layout_page where layout_id = $1`, [id]);
      for (const [i, p] of b.pages.entries()) {
        const pid = (await c.query<{ id: number }>(`insert into till_layout_page (layout_id, name, section, colour, sort) values ($1, $2, $3, $4, $5) returning id`, [id, p.name, p.section ?? null, p.colour, i])).rows[0]!.id;
        for (const x of p.buttons) await c.query(`insert into till_layout_button (page_id, pos, plu, label, colour) values ($1, $2, $3, $4, $5)`, [pid, x.pos, x.plu, x.label, x.colour]);
      }
      await c.query(`update till_layout set updated_at = now() where id = $1`, [id]);
      return loadLayout(c, id);
    });
  });

  // Which layout a site's tills use (none: buttons by course and category, as before).
  app.post('/v1/admin/sites/:code/layout', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.object({ layoutId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update site set till_layout_id = $2 where code = $1`, [code, b.layoutId]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Site not found');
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
    leatOnly: z.boolean().default(false),
  }).strict();

  app.get('/v1/admin/discounts', async (req) => asAdmin(req, async (c) => ({
    rules: (await c.query(`select id, code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, sort, leat_only
                             from discount_rule order by sort, name`)).rows,
  })));

  app.post('/v1/admin/discounts', async (req) => {
    const b = RuleBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const code = b.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 14) + '_' + Math.random().toString(36).slice(2, 6).toUpperCase();
      const r = await c.query(
        `insert into discount_rule (code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, leat_only, sort)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, (select coalesce(max(sort), 0) + 10 from discount_rule)) returning id`,
        [code.replace(/^_/, 'D'), b.name, b.kind, b.kind === 'comp' ? 'line' : b.scope, b.kind === 'percent' && !b.open ? b.percentBp : null,
         b.kind === 'amount' || (b.kind === 'percent' && b.open), b.kind === 'percent' && b.open ? b.maxBp : null, b.kind === 'amount' || (b.kind === 'comp' && b.leatOnly) ? b.maxPence : null,
         b.leatOnly ? 'team' : b.minRole, b.leatOnly ? false : b.needsNote, b.active, b.leatOnly]);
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
        `update discount_rule set name = $2, percent_bp = $3, open = $4, max_bp = $5, max_pence = $6, min_role = $7, needs_note = $8, active = $9, leat_only = $10
          where id = $1`,
        [id, b.name, cur.kind === 'percent' && !b.open ? b.percentBp : null, cur.kind === 'amount' || (cur.kind === 'percent' && b.open),
         cur.kind === 'percent' && b.open ? b.maxBp : null, cur.kind === 'amount' || (cur.kind === 'comp' && b.leatOnly) ? b.maxPence : null,
         b.leatOnly ? 'team' : b.minRole, b.leatOnly ? false : b.needsNote, b.active, b.leatOnly]);
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- Leat

  app.get('/v1/admin/leat', async (req) => asAdmin(req, async (c) => {
    let shops: { uuid: string; name: string }[] = [];
    let rewards: { uuid: string; title: string; requiredCredits: number; active: boolean }[] = [];
    let promotions: { uuid: string; name: string }[] = [];
    let error: string | null = null;
    if (leat) {
      try { [shops, rewards, promotions] = await Promise.all([leat.shops(), leat.rewards(), leat.promotions()]); }
      catch (e) { error = e instanceof Error ? e.message : String(e); }
    }
    return {
      connected: !!leat, error, shops, rewards, promotions,
      sites: (await c.query(`select code, name, leat_shop_uuid from site order by name`)).rows,
      links: (await c.query(`select l.kind, l.leat_uuid, l.name, l.rule_id, r.name as rule_name from leat_link l join discount_rule r on r.id = l.rule_id order by l.kind, l.name`)).rows,
      rules: (await c.query(`select id, name, kind, scope from discount_rule where leat_only and active order by name`)).rows,
      counts: (await c.query(`select status, count(*)::int as n from leat_job group by status`)).rows,
      problems: (await c.query(
        `select j.id, s.code as site, j.kind, j.status, j.attempts, j.last_error, j.created_at
           from leat_job j join site s on s.id = j.site_id
          where j.last_error is not null and j.status in ('pending', 'failed') order by j.created_at desc limit 30`)).rows,
      unknown: (await c.query(
        `select p.id, s.code as site, p.kind, p.amount_pence, p.card_label, p.created_at, st.display_name as staff, p.order_id
           from leat_payment p join site s on s.id = p.site_id join staff st on st.id = p.staff_id
          where p.status = 'unknown' order by p.created_at`)).rows,
    };
  }));

  app.post('/v1/admin/leat/sites/:code', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const b = z.object({ shopUuid: z.uuid().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update site set leat_shop_uuid = $2 where code = $1`, [code, b.shopUuid]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'No such site');
      return { ok: true };
    });
  });

  // Which Leat reward or voucher promotion gives which "Leat only" discount. ruleId null unlinks it.
  app.post('/v1/admin/leat/links', async (req) => {
    const b = z.object({ kind: z.enum(['reward', 'promotion']), leatUuid: z.uuid(), name: z.string().trim().min(1).max(120),
      ruleId: z.number().int().positive().nullable() }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      if (b.ruleId === null) {
        await c.query(`delete from leat_link where kind = $1 and leat_uuid = $2`, [b.kind, b.leatUuid]);
        return { ok: true };
      }
      const rule = (await c.query(`select 1 from discount_rule where id = $1 and leat_only`, [b.ruleId])).rows[0];
      if (!rule) throw new HttpError(409, 'not_allowed', 'Choose a discount marked "Leat only"');
      await c.query(
        `insert into leat_link (kind, leat_uuid, name, rule_id) values ($1, $2, $3, $4)
         on conflict (kind, leat_uuid) do update set name = excluded.name, rule_id = excluded.rule_id`,
        [b.kind, b.leatUuid, b.name, b.ruleId]);
      return { ok: true };
    });
  });

  app.post('/v1/admin/leat/retry', async (req) => asAdmin(req, async (c) => ({
    retried: (await c.query<{ n: number }>(`select leat_job_retry() as n`)).rows[0]!.n,
  })));

  app.post('/v1/admin/leat/payments/:id/resolve', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const b = z.object({ note: z.string().trim().min(3).max(200) }).strict().parse(req.body);
    return asAdmin(req, async (c) => { await c.query(`select leat_payment_resolve($1, $2)`, [id, b.note]); return { ok: true }; });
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

  // ------------------------------------------------------------ options (modifiers) and quick notes

  app.get('/v1/admin/modifiers', async (req) => asAdmin(req, async (c) => ({
    groups: (await c.query(
      `select g.id, g.name, g.min_choices, g.max_choices, g.active,
              coalesce((select json_agg(json_build_object('id', o.id, 'name', o.name, 'price_pence', o.price_pence, 'active', o.active, 'is_side', o.is_side) order by o.sort, o.id)
                          from modifier_option o where o.group_id = g.id), '[]') as options,
              coalesce((select json_agg(json_build_object('plu', p.plu, 'name', p.name) order by p.name)
                          from product_modifier_group pmg join product p on p.id = pmg.product_id where pmg.group_id = g.id), '[]') as products
         from modifier_group g order by g.active desc, g.name`)).rows,
    notes: (await c.query(`select id, applies_to, text, sort, active from preset_note order by applies_to, sort, id`)).rows,
  })));

  const GroupBody = z.object({
    name: z.string().trim().min(1).max(60),
    minChoices: z.number().int().min(0).max(10), maxChoices: z.number().int().min(1).max(10),
    active: z.boolean().default(true),
    options: z.array(z.object({ id: z.number().int().positive().optional(), name: z.string().trim().min(1).max(60), pricePence: z.number().int().min(0).max(100000), active: z.boolean().default(true), isSide: z.boolean().default(false) }).strict()).max(40),
    plus: z.array(z.number().int().positive()).max(2000),
  }).strict().refine((g) => g.maxChoices >= g.minChoices, 'the most choices cannot be fewer than the least');

  async function saveGroup(c: pg.PoolClient, id: number, b: z.infer<typeof GroupBody>) {
    for (const [i, o] of b.options.entries()) {
      if (o.id) {
        const r = await c.query(`update modifier_option set name = $3, price_pence = $4, active = $5, sort = $6, is_side = $7 where id = $1 and group_id = $2`, [o.id, id, o.name, o.pricePence, o.active, i, o.isSide]);
        if (!r.rowCount) throw new HttpError(404, 'not_found', 'That option is not in this group');
      } else {
        await c.query(`insert into modifier_option (group_id, name, price_pence, active, sort, is_side) values ($1, $2, $3, $4, $5, $6)`, [id, o.name, o.pricePence, o.active, i, o.isSide]);
      }
    }
    const products = (await c.query<{ id: string; plu: number }>(`select id, plu from product where plu = any($1::int[])`, [b.plus])).rows;
    const missing = b.plus.filter((p) => !products.some((x) => x.plu === p));
    if (missing.length) throw new HttpError(404, 'not_found', `No product with PLU ${missing.slice(0, 5).join(', ')}`);
    await c.query(`delete from product_modifier_group where group_id = $1 and not (product_id = any($2::bigint[]))`, [id, products.map((p) => p.id)]);
    for (const p of products) {
      await c.query(`insert into product_modifier_group (product_id, group_id) values ($1, $2) on conflict do nothing`, [p.id, id]);
    }
  }

  app.post('/v1/admin/modifiers', async (req) => {
    const b = GroupBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const id = (await c.query<{ id: number }>(`insert into modifier_group (name, min_choices, max_choices, active) values ($1, $2, $3, $4) returning id`,
        [b.name, b.minChoices, b.maxChoices, b.active])).rows[0]!.id;
      await saveGroup(c, id, b);
      return { id };
    });
  });

  app.post('/v1/admin/modifiers/:id', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const b = GroupBody.parse(req.body);
    return asAdmin(req, async (c) => {
      const r = await c.query(`update modifier_group set name = $2, min_choices = $3, max_choices = $4, active = $5 where id = $1`, [id, b.name, b.minChoices, b.maxChoices, b.active]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'No such group');
      await saveGroup(c, id, b);
      return { ok: true };
    });
  });

  app.post('/v1/admin/notes', async (req) => {
    const b = z.object({ notes: z.array(z.object({
      id: z.number().int().positive().optional(), appliesTo: z.string().trim().min(1).max(60),
      text: z.string().trim().min(1).max(40), active: z.boolean().default(true),
    }).strict()).max(300) }).strict().parse(req.body);
    return asAdmin(req, async (c) => {
      for (const [i, n] of b.notes.entries()) {
        if (n.id) await c.query(`update preset_note set applies_to = $2, text = $3, active = $4, sort = $5 where id = $1`, [n.id, n.appliesTo, n.text, n.active, i]);
        else await c.query(`insert into preset_note (applies_to, text, active, sort) values ($1, $2, $3, $4)`, [n.appliesTo, n.text, n.active, i]);
      }
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ licensed hours and refusals

  app.post('/v1/admin/sites/:code/licence', async (req) => {
    const code = SiteCode.parse((req.params as { code: string }).code);
    const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
    const b = z.object({ hours: z.array(z.object({ dow: z.number().int().min(0).max(6), opens: Time, closes: Time }).strict()).max(7) }).strict().parse(req.body);
    if (new Set(b.hours.map((h) => h.dow)).size !== b.hours.length) throw new HttpError(400, 'bad_request', 'Each day once');
    return asAdmin(req, async (c) => {
      const site = (await c.query<{ id: number }>(`select id from site where code = $1`, [code])).rows[0];
      if (!site) throw new HttpError(404, 'not_found', 'No such site');
      await c.query(`delete from site_licence_hours where site_id = $1 and not (dow = any($2::smallint[]))`, [site.id, b.hours.map((h) => h.dow)]);
      for (const h of b.hours) {
        await c.query(`insert into site_licence_hours (site_id, dow, opens, closes) values ($1, $2, $3, $4)
                       on conflict (site_id, dow) do update set opens = excluded.opens, closes = excluded.closes
                       where (site_licence_hours.opens, site_licence_hours.closes) is distinct from (excluded.opens, excluded.closes)`,
          [site.id, h.dow, h.opens, h.closes]);
      }
      return { ok: true };
    });
  });

  // Accommodation rung on the tills, to check against eviivo.
  app.get('/v1/admin/accommodation', async (req) => {
    const q = z.object({ site: SiteCode.optional(), from: z.iso.date(), to: z.iso.date() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      lines: (await c.query(`select * from accommodation_report($1, $2::date, $3::date)`, [q.site ?? null, q.from, q.to])).rows,
    }));
  });

  app.get('/v1/admin/holds', async (req) => asAdmin(req, async (c) => ({
    holds: (await c.query(`select * from card_holds_live()`)).rows,
  })));

  app.get('/v1/admin/refusals', async (req) => {
    const q = z.object({ site: SiteCode.optional() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      refusals: (await c.query(
        `select r.at, s.code as site, s.name as site_name, r.reason, r.note, st.display_name as staff
           from refusal r join site s on s.id = r.site_id join staff st on st.id = r.staff_id
          where ($1::text is null or s.code = $1) order by r.at desc limit 200`, [q.site ?? null])).rows,
    }));
  });

  // ------------------------------------------------------------ cards taken on the machine by itself

  // Manual card payments in a period, how each matched against Dojo, and Dojo sales on no bill.
  app.get('/v1/admin/manual-cards', async (req) => {
    const q = z.object({ site: SiteCode.optional(), from: z.iso.date(), to: z.iso.date() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      payments: (await c.query(`select * from manual_card_report($1, $2::date, $3::date)`, [q.site ?? null, q.from, q.to])).rows,
      unaccounted: (await c.query(`select * from dojo_unaccounted($1::date, $2::date)`, [q.from, q.to])).rows,
      dojo: (await c.query(`select count(*)::int as rows, min(at) as first, max(at) as last, max(uploaded_at) as uploaded from dojo_txn`)).rows[0],
    }));
  });

  // A transactions export from the Dojo portal: stored, then every waiting payment is matched.
  app.post('/v1/admin/dojo/upload', { bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const b = z.object({ csv: z.string().min(1).max(10 * 1024 * 1024) }).strict().parse(req.body);
    const parsed = parseDojoCsv(b.csv);
    if (!parsed.columns.date || !parsed.columns.amount) {
      throw new HttpError(400, 'bad_file', 'That does not look like a Dojo transactions export: it needs a date and an amount column');
    }
    return asAdmin(req, async (c, me) => {
      let added = 0;
      for (const r of parsed.rows) {
        const ins = await c.query(
          `insert into dojo_txn (at, amount_pence, last4, reference, terminal, kind, uploaded_by)
           values ($1, $2, $3, $4, $5, $6, $7) on conflict (at, amount_pence, last4, reference) do nothing`,
          [r.at, r.amountPence, r.last4, r.reference, r.terminal, r.kind, me.id]);
        added += ins.rowCount ?? 0;
      }
      const matched = (await c.query<{ n: number }>(`select dojo_match_auto() as n`)).rows[0]!.n;
      return { read: parsed.rows.length, added, skipped: parsed.skipped, matched, columns: parsed.columns };
    });
  });

  app.post('/v1/admin/manual-cards/:id/checked', async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const b = z.object({ note: z.string().trim().min(5).max(200) }).strict().parse(req.body);
    return asAdmin(req, async (c) => { await c.query(`select dojo_mark_checked($1, $2)`, [id, b.note]); return { ok: true }; });
  });

  // The cloud's own journal and every site server's, newest first.
  app.get('/v1/admin/journal', async (req) => {
    const q = z.object({ before: z.iso.datetime().optional(), event: z.string().max(40).optional() }).parse(req.query);
    return asAdmin(req, async (c) => ({
      entries: (await c.query(
        `select j.seq, j.at, s.code as site, j.event, j.data, st.display_name as staff, ap.display_name as approver,
                a.display_name as manager, j.source
           from (select seq, at, site_id, event, data, actor_staff_id, approver_staff_id, 'cloud' as source from journal
                 union all
                 select seq, at, site_id, event, data, actor_staff_id, approver_staff_id, 'site server' from site_journal) j
           left join site s on s.id = j.site_id left join staff st on st.id = j.actor_staff_id
           left join staff ap on ap.id = j.approver_staff_id left join admin_user a on a.id = (j.data->>'admin')::bigint
          where ($1::timestamptz is null or j.at < $1) and ($2::text is null or j.event like $2 || '%')
          order by j.at desc, j.seq desc limit 100`, [q.before ?? null, q.event ?? null])).rows,
    }));
  });
}
