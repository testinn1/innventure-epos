// Back office: signing in with a password and an authenticator code, and what a manager
// can and cannot do. Also proves the database refuses back-office changes without a manager.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { getApp, owner, pool, signIn, till } from './helpers.js';
import { testEnv } from './env.js';

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

function base32Decode(s: string) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, n = 0; const out: number[] = [];
  for (const ch of s) { bits = (bits << 5) | a.indexOf(ch); n += 5; if (n >= 8) { out.push((bits >> (n - 8)) & 255); n -= 8; } }
  return Buffer.from(out);
}
function totp(secret: string, offsetSteps = 0) {
  const step = Math.floor(Date.now() / 30000) + offsetSteps;
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[19]! & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}

const H = { 'x-epos-admin': '1' };
async function post(url: string, payload: object, cookie?: string) {
  return (await getApp()).inject({ method: 'POST', url, payload, headers: { ...H, ...(cookie ? { cookie } : {}) } });
}
async function get(url: string, cookie?: string) {
  return (await getApp()).inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
}
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

const ADMIN = { email: 'james@innventure.co.uk', name: 'James', password: 'correct horse battery staple' };
let secret = '';
let adminCookie = '';

async function login(email: string, password: string, sec: string, offset = 0) {
  const r = await post('/v1/admin/login', { email, password, code: totp(sec, offset) });
  return r;
}

describe('first manager and signing in', () => {
  it('needs the set-up code, and works only once', async () => {
    expect((await get('/v1/admin/state')).json()).toMatchObject({ setupNeeded: true, setupEnabled: true });
    expect((await post('/v1/admin/setup', { ...ADMIN, code: 'wrong-code-wrong-code-wrong' })).statusCode).toBe(403);
    expect((await post('/v1/admin/setup', { ...ADMIN, code: testEnv.ADMIN_SETUP_CODE })).statusCode).toBe(200);
    expect((await post('/v1/admin/setup', { ...ADMIN, email: 'x@y.co', code: testEnv.ADMIN_SETUP_CODE })).statusCode).toBe(403);
  });

  it('makes a new manager set up an authenticator app, then needs its code every time', async () => {
    const first = (await post('/v1/admin/login', { email: ADMIN.email, password: ADMIN.password })).json();
    expect(first.status).toBe('enrol');
    expect(first.otpauth).toContain('otpauth://totp/');
    secret = first.secret;

    const ok = await login(ADMIN.email, ADMIN.password, secret);
    expect(ok.json().status).toBe('ok');
    adminCookie = cookieOf(ok);
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict/);

    // Without a code, it asks for one; the same code cannot be used twice.
    expect((await post('/v1/admin/login', { email: ADMIN.email, password: ADMIN.password })).json().status).toBe('need_code');
    expect((await login(ADMIN.email, ADMIN.password, secret)).statusCode).toBe(401);
    expect((await get('/v1/admin/state', adminCookie)).json().me.email).toBe(ADMIN.email);
  });

  it('locks the account after 10 wrong tries', async () => {
    await post('/v1/admin/managers', { email: 'temp@innventure.co.uk', name: 'Temp', role: 'editor', password: 'temporary-password-1' }, adminCookie);
    for (let i = 0; i < 10; i++) await post('/v1/admin/login', { email: 'temp@innventure.co.uk', password: 'wrong password here' });
    expect((await post('/v1/admin/login', { email: 'temp@innventure.co.uk', password: 'temporary-password-1' })).statusCode).toBe(423);
  });

  it('refuses requests from other websites and signs out idle sessions', async () => {
    const app = await getApp();
    const noHeader = await app.inject({ method: 'POST', url: '/v1/admin/products/1', payload: {}, headers: { cookie: adminCookie } });
    expect(noHeader.statusCode).toBe(403);

    const s = await login(ADMIN.email, ADMIN.password, secret, 1);
    const c = cookieOf(s);
    await owner.query(`update admin_session set idle_until = now() - interval '1 second' where token_hash = digest($1, 'sha256')`, [c.split('=')[1]]);
    expect((await get('/v1/admin/sites', c)).statusCode).toBe(401);
  });
});

describe('the database refuses back-office changes without a manager', () => {
  it('even from the API’s own database login', async () => {
    const ctx = { siteId: 3 };
    await expect(withTx(pool, ctx, (c) => c.query(`update product set master_price_pence = 1 where plu = 237713`)))
      .rejects.toMatchObject({ code: '42501' });
    await expect(withTx(pool, ctx, (c) => c.query(`insert into staff (display_name, pin_lookup) values ('Sneaky', digest('x', 'sha256'))`)))
      .rejects.toMatchObject({ code: '42501' });
    // A made-up session token does not count.
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.admin_token', repeat('a', 64), true)`);
      await expect(c.query(`update product set master_price_pence = 1 where plu = 237713`)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('rollback'); c.release();
    }
    // And the API cannot read password hashes or authenticator secrets.
    await expect(pool.query(`select password_hash from admin_user`)).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query(`select totp_key from admin_user`)).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query(`select * from admin_session`)).rejects.toMatchObject({ code: '42501' });
  });
});

describe('what a manager can do', () => {
  it('changes a site price, the till charges it, and the journal names the manager', async () => {
    const r = await post('/v1/admin/products/237713/sites/RUSTY', { available: true, pricePence: 2050 }, adminCookie);
    expect(r.statusCode).toBe(200);
    const t = await till('RUSTY');
    const menu = (await t.call('GET', '/v1/menu')).json().items;
    expect(menu.find((i: { plu: number }) => i.plu === 237713).price_pence).toBe(2050);
    const detail = (await get('/v1/admin/products/237713', adminCookie)).json();
    expect(detail.history[0]).toMatchObject({ event: 'site_product.change', by: 'James' });
    await post('/v1/admin/products/237713/sites/RUSTY', { available: true, pricePence: 1950 }, adminCookie);
  });

  it('adds staff with a PIN that works on the till, and switches them off', async () => {
    const r = (await post('/v1/admin/staff', { name: 'New Starter', site: 'RUSTY', role: 'team' }, adminCookie)).json();
    expect(r.pin).toMatch(/^\d{6}$/);
    const t = await till('RUSTY');
    const session = await signIn(t.dev, r.pin);
    expect(session).toBeTruthy();
    await post(`/v1/admin/staff/${r.staffId}`, { active: false }, adminCookie);
    await expect(signIn(t.dev, r.pin)).rejects.toThrow();
    const reset = (await post(`/v1/admin/staff/${r.staffId}`, { active: true, resetPin: true }, adminCookie)).json();
    expect(reset.pin).not.toBe(r.pin);
    await expect(signIn(t.dev, r.pin)).rejects.toThrow();
    expect(await signIn(t.dev, reset.pin)).toBeTruthy();
  });

  it('issues a set-up code for a new till and can revoke it', async () => {
    const d = (await post('/v1/admin/devices', { site: 'WELLY', name: 'Bar till 3', kind: 'till' }, adminCookie)).json();
    expect(d.code).toMatch(/^[A-Z2-9]{8}$/);
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/v1/devices/enrol', payload: { code: d.code } })).statusCode).toBe(200);
    expect((await post(`/v1/admin/devices/${d.deviceId}/revoke`, {}, adminCookie)).statusCode).toBe(200);
  });

  it('links only real Dojo card machines to tills, and journals it', async () => {
    const t = (await get('/v1/admin/dojo/terminals', adminCookie)).json();
    expect(t.connected).toBe(true);
    expect(t.terminals.map((x: { id: string }) => x.id)).toContain('tm_rusty_bar_1');
    const till = (await post('/v1/admin/devices', { site: 'WELLY', name: 'Card till', kind: 'till' }, adminCookie)).json();
    expect((await post(`/v1/admin/devices/${till.deviceId}`, { dojoTerminalId: 'tm_not_ours' }, adminCookie)).statusCode).toBe(409);
    expect((await post(`/v1/admin/devices/${till.deviceId}`, { dojoTerminalId: 'tm_rusty_bar_1' }, adminCookie)).statusCode).toBe(200);
    const pass = (await post('/v1/admin/devices', { site: 'WELLY', name: 'Pass', kind: 'kitchen' }, adminCookie)).json();
    expect((await post(`/v1/admin/devices/${pass.deviceId}`, { dojoTerminalId: 'tm_rusty_bar_2' }, adminCookie)).statusCode).toBe(409);
    expect((await post(`/v1/admin/devices/${till.deviceId}`, { dojoTerminalId: 'tm_rusty_bar_1' })).statusCode).not.toBe(200);
    const j = await owner.query(`select data from journal where event = 'device.card_machine' and data->>'device' = $1`, [till.deviceId]);
    expect(j.rows[0].data.to).toBe('tm_rusty_bar_1');
  });

  it('adds printers only on the pub network', async () => {
    const bad = await post('/v1/admin/printers', { site: 'RUSTY', name: 'Kitchen', station: 'kitchen', host: '8.8.8.8', type: 'impact' }, adminCookie);
    expect(bad.statusCode).toBe(409);
    expect(bad.json().message).toContain("pub's own network");
    const ok = await post('/v1/admin/printers', { site: 'RUSTY', name: 'Kitchen', station: 'kitchen', host: '192.168.1.50', type: 'impact', model: 'Bixolon SRP-275III' }, adminCookie);
    expect(ok.statusCode).toBe(200);
    expect((await post(`/v1/admin/printers/${ok.json().id}/test`, {}, adminCookie)).statusCode).toBe(200);
  });

  it('saves and removes a receipt logo, checking its shape, and journals it', async () => {
    const bits = Buffer.alloc((16 / 8) * 4, 0xf0).toString('base64');
    expect((await post('/v1/admin/sites/RUSTY/logo', { width: 16, height: 4, bitmap: bits }, adminCookie)).statusCode).toBe(200);
    expect((await post('/v1/admin/sites/RUSTY/logo', { width: 16, height: 5, bitmap: bits }, adminCookie)).statusCode).toBe(400);
    expect((await post('/v1/admin/sites/RUSTY/logo', { width: 12, height: 4, bitmap: bits }, adminCookie)).statusCode).toBe(400);
    const sites = (await get('/v1/admin/sites', adminCookie)).json().sites;
    expect(sites.find((x: { code: string }) => x.code === 'RUSTY')).toMatchObject({ logo_width: 16, logo_height: 4 });
    const j = await owner.query(`select data from journal where event = 'site.changed' order by seq desc limit 1`);
    expect(j.rows[0].data).toMatchObject({ logo_changed: true, logo: '16x4', admin: expect.any(Number) });
    expect((await post('/v1/admin/sites/RUSTY/logo', { remove: true }, adminCookie)).statusCode).toBe(200);
    // Without a manager session the database refuses.
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/v1/admin/sites/RUSTY/logo', payload: { remove: true }, headers: H })).statusCode).toBe(401);
  });

  it('only admins add managers', async () => {
    await post('/v1/admin/managers', { email: 'ellie@innventure.co.uk', name: 'Ellie', role: 'editor', password: 'first-password-ellie' }, adminCookie);
    const first = (await post('/v1/admin/login', { email: 'ellie@innventure.co.uk', password: 'first-password-ellie' })).json();
    const ok = await login('ellie@innventure.co.uk', 'first-password-ellie', first.secret);
    expect(ok.json()).toMatchObject({ status: 'ok', mustChangePassword: true });
    const ellie = cookieOf(ok);
    expect((await post('/v1/admin/managers', { email: 'x@innventure.co.uk', name: 'X', role: 'admin', password: 'another-password-1' }, ellie)).statusCode).toBe(403);
    expect((await post('/v1/admin/password', { current: 'first-password-ellie', next: 'ellies-own-password' }, ellie)).statusCode).toBe(200);
  });
});

describe('Tevalis import', () => {
  const csv = readFileSync(new URL('./fixtures/tevalis-sample.csv', import.meta.url), 'utf8');

  it('previews without changing anything, then applies, and a second run changes nothing', async () => {
    const preview = (await post('/v1/admin/import/tevalis', { csv, apply: false }, adminCookie)).json();
    expect(preview.summary.products).toBeGreaterThan(5);
    expect(preview.issues.some((i: { kind: string }) => i.kind === 'No PLU')).toBe(true);
    expect(preview.issues.some((i: { kind: string }) => i.kind === 'Not imported')).toBe(true);
    expect((await owner.query(`select 1 from product where plu = 228031`)).rowCount).toBe(0);

    const first = (await post('/v1/admin/import/tevalis', { csv, apply: true }, adminCookie)).json();
    expect(first.applied.productsCreated).toBeGreaterThan(0);
    const gavi = (await get('/v1/admin/products/228032', adminCookie)).json();
    expect(gavi.product).toMatchObject({ name: 'Gavi di Gavi 175ml', course: 'drinks', station: 'bar' });
    expect(gavi.sites.find((s: { code: string }) => s.code === 'XKEYS')).toMatchObject({ available: true, price_pence: 1055 });

    const again = (await post('/v1/admin/import/tevalis', { csv, apply: true }, adminCookie)).json();
    expect(again.applied).toMatchObject({ productsCreated: 0, productsUpdated: 0, sitePricesChanged: 0, switchedOff: 0 });
  });

  it('needs a signed-in manager to apply', async () => {
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: '/v1/admin/import/tevalis', payload: { csv, apply: true }, headers: H });
    expect(r.statusCode).toBe(401);
  });
});

describe('table plans and till layouts', () => {
  it('saves a table plan, switches off tables left out, and journals names', async () => {
    const plan = {
      areas: [
        { name: 'Restaurant', tables: [
          { label: '1', seats: 4, shape: 'square', x: 2, y: 2, w: 8, h: 8 },
          { label: '2', seats: 2, shape: 'round', x: 14, y: 2, w: 6, h: 6 },
        ] },
        { name: 'Garden', tables: [{ label: 'G1', seats: 6, shape: 'rect', x: 2, y: 2, w: 14, h: 8 }] },
      ],
    };
    const r = (await post('/v1/admin/floor/WELLY', plan, adminCookie)).json();
    expect(r.areas.map((a: { name: string }) => a.name)).toEqual(['Restaurant', 'Garden']);
    expect(r.areas[0].tables).toHaveLength(2);
    // Drop table 2 and rename G1.
    const next = { areas: [
      { id: r.areas[0].id, name: 'Restaurant', tables: [r.areas[0].tables.find((t: { label: string }) => t.label === '1')] },
      { id: r.areas[1].id, name: 'Garden', tables: [{ ...r.areas[1].tables[0], label: 'Garden 1' }] },
    ] };
    const r2 = (await post('/v1/admin/floor/WELLY', next, adminCookie)).json();
    expect(r2.areas.flatMap((a: { tables: { label: string }[] }) => a.tables.map((t) => t.label)).sort()).toEqual(['1', 'Garden 1']);
    expect((await owner.query(`select active from dining_table where label = '2'`)).rows[0].active).toBe(false);
    expect((await post('/v1/admin/floor/WELLY', { areas: [{ name: 'X', tables: [plan.areas[0]!.tables[0], plan.areas[0]!.tables[0]] }] }, adminCookie)).statusCode).toBe(400);
    expect((await post('/v1/admin/floor/WELLY', plan)).statusCode).not.toBe(200);
    const j = await owner.query(`select count(*)::int as n from journal where event in ('table.created', 'table.changed')`);
    expect(j.rows[0].n).toBeGreaterThanOrEqual(4);
  });

  it('builds a layout from a site, saves it, and gives it to a site', async () => {
    const l = (await post('/v1/admin/layouts', { name: 'Pub standard', fromSite: 'RUSTY' }, adminCookie)).json();
    expect(l.pages.length).toBeGreaterThan(0);
    expect(l.pages[0].buttons.length).toBeGreaterThan(0);
    expect(l.pages.every((p: { section: string | null }) => ['Food', 'Drink', 'Accommodation'].includes(p.section ?? ''))).toBe(true);
    const save = {
      name: 'Pub standard', cols: 5, rows: 4,
      pages: [{ name: 'Favourites', section: 'Drink', colour: '#e8a640', buttons: [
        { pos: 0, plu: 221413, label: 'Coke', colour: '#c0392b' },
        { pos: 6, plu: 237713, label: null, colour: null },
      ] }],
    };
    const saved = (await post(`/v1/admin/layouts/${l.id}`, save, adminCookie)).json();
    expect(saved.pages[0].buttons.map((b: { pos: number }) => b.pos)).toEqual([0, 6]);
    expect(saved.pages[0].section).toBe('Drink');
    expect((await post(`/v1/admin/layouts/${l.id}`, { ...save, pages: [{ ...save.pages[0], buttons: [{ pos: 25, plu: 221413, label: null, colour: null }] }] }, adminCookie)).statusCode).toBe(400);
    expect((await post(`/v1/admin/layouts/${l.id}`, { ...save, pages: [{ ...save.pages[0], buttons: [{ pos: 1, plu: 999999999, label: null, colour: null }] }] }, adminCookie)).statusCode).toBe(400);
    const copy = (await post('/v1/admin/layouts', { name: 'Pub copy', copyFrom: l.id }, adminCookie)).json();
    expect(copy.pages[0].buttons).toHaveLength(2);
    expect(copy.pages[0].section).toBe('Drink');
    expect((await post('/v1/admin/sites/RUSTY/layout', { layoutId: l.id }, adminCookie)).statusCode).toBe(200);
    expect((await get('/v1/admin/layouts', adminCookie)).json().layouts.find((x: { id: number }) => x.id === l.id).sites).toEqual(['RUSTY']);
    await post('/v1/admin/sites/RUSTY/layout', { layoutId: null }, adminCookie);
  });
  it('matches a printed menu to what a site sells, without saving anything', async () => {
    const text = 'DESSERTS\nEton Mess 8.95\nMeringue, strawberries and cream.\nApple Pie £8.95\nChocolate Brownie\n9.95\n'
      + 'COCKTAILS\nEspresso Martini 10.50\nUnicorn Tears 12.00\nBRANDY\nMartell 4.90 9.80';
    const site = (await owner.query(`select id from site where code = 'DARRYS'`)).rows[0].id;
    for (const [plu, name, price, measure] of [[99931, 'Eton Mess', 895, null], [99932, 'Apple Pie', 895, null], [99933, 'Chocolate Fudge Brownie', 995, null],
      [99934, 'FM Brownie', 0, null], [99935, 'CKC Espresso Martini', 1050, null], [99936, 'CKC French Martini', 1050, null],
      [99937, 'Martell 25ml', 490, '25ml'], [99938, 'Martell 50ml', 980, '50ml']] as const) {
      const id = (await owner.query(`insert into product (plu, name, vat_code_id, default_course, master_price_pence, station, measure)
        values ($1, $2, 2, 'none', $3, 'none', $4) returning id`, [plu, name, price, measure])).rows[0].id;
      await owner.query(`insert into site_product (site_id, product_id, available) values ($1, $2, true)`, [site, id]);
    }
    const before = (await owner.query(`select count(*)::int as n from till_layout`)).rows[0].n;
    const res = await post('/v1/admin/layouts/menu-match', { site: 'DARRYS', text }, adminCookie);
    expect(res.statusCode).toBe(200);
    const r = res.json();
    const row = (s: number, i: number) => { const x = r.sections[s].items[i]; return [x.name, x.status, x.match?.plu ?? null]; };
    expect(r.sections.map((s: { name: string }) => s.name)).toEqual(['DESSERTS', 'COCKTAILS', 'BRANDY']);
    expect(r.sections[0].items).toHaveLength(3);
    expect(row(0, 0)).toEqual(['Eton Mess', 'matched', 99931]);
    expect(row(0, 1)).toEqual(['Apple Pie', 'matched', 99932]);
    expect(row(0, 2)).toEqual(['Chocolate Brownie', 'matched', 99933]);
    expect(row(1, 0)).toEqual(['Espresso Martini', 'matched', 99935]);
    expect(row(1, 1)).toEqual(['Unicorn Tears', 'missing', null]);
    expect(row(2, 0)).toEqual(['Martell', 'matched', 99937]);
    expect((await owner.query(`select count(*)::int as n from till_layout`)).rows[0].n).toBe(before);
    expect((await post('/v1/admin/layouts/menu-match', { site: 'DARRYS', text })).statusCode).not.toBe(200);
    expect((await post('/v1/admin/layouts/menu-match', { site: 'NOPE', text }, adminCookie)).statusCode).toBe(404);
    expect((await post('/v1/admin/layouts/menu-match', { site: 'RUSTY', text: 'x'.repeat(100_001) }, adminCookie)).statusCode).toBe(400);
  });

  it('lists the prices per kg for the scale software', async () => {
    const site = (await owner.query(`select id from site where code = 'CHEESE'`)).rows[0].id;
    const id = (await owner.query(`insert into product (plu, name, vat_code_id, default_course, master_price_pence, station, sold_by_weight)
      values (99920, 'Test Cheddar', 2, 'none', 3200, 'none', true) returning id`)).rows[0].id;
    await owner.query(`insert into site_product (site_id, product_id, price_pence, available) values ($1, $2, 3450, true)`, [site, id]);
    const r = (await get('/v1/admin/scale-prices/CHEESE', adminCookie)).json();
    expect(r.items).toContainEqual({ plu: 99920, name: 'Test Cheddar', per_kg_pence: 3450 });
    expect((await get('/v1/admin/scale-prices/CHEESE')).statusCode).not.toBe(200);
  });
});

describe('IndiCater in the back office', () => {
  it('shows not connected without settings, and links a site to an outlet', async () => {
    const r = (await get('/v1/admin/indicater', adminCookie)).json();
    expect(r.connected).toBe(false);
    expect(r.sites.length).toBe(9);
    expect((await post('/v1/admin/indicater/sites/RUSTY', { outletId: 7 }, adminCookie)).statusCode).toBe(200);
    expect((await owner.query(`select indicater_outlet_id from site where code = 'RUSTY'`)).rows[0].indicater_outlet_id).toBe(7);
    expect((await post('/v1/admin/indicater/sites/RUSTY', { outletId: 7 })).statusCode).not.toBe(200);
    expect((await post('/v1/admin/indicater/retry', {}, adminCookie)).statusCode).toBe(503);
    await post('/v1/admin/indicater/sites/RUSTY', { outletId: null }, adminCookie);
  });
});

describe('Workforce in the back office', () => {
  it('links staff to Workforce users, one each, and journals it', async () => {
    const r = (await get('/v1/admin/workforce', adminCookie)).json();
    expect(r.connected).toBe(false);
    const s = r.staff[0];
    expect((await post(`/v1/admin/workforce/staff/${s.id}`, { userId: 777 }, adminCookie)).statusCode).toBe(200);
    const other = r.staff[1];
    expect((await post(`/v1/admin/workforce/staff/${other.id}`, { userId: 777 }, adminCookie)).statusCode).toBe(409);
    expect((await post(`/v1/admin/workforce/staff/${s.id}`, { userId: 777 })).statusCode).not.toBe(200);
    expect((await post('/v1/admin/workforce/sites/RUSTY', { teamId: 5 }, adminCookie)).statusCode).toBe(200);
    expect((await post('/v1/admin/workforce/match', {}, adminCookie)).statusCode).toBe(503);
    await post(`/v1/admin/workforce/staff/${s.id}`, { userId: null }, adminCookie);
  });
});

describe('till functions in the back office', () => {
  it('sets up options, links them to products, and edits quick notes', async () => {
    const made = await post('/v1/admin/modifiers', { name: 'Cooking', minChoices: 1, maxChoices: 1, options: [{ name: 'Rare', pricePence: 0 }, { name: 'Medium', pricePence: 0 }], plus: [237713] }, adminCookie);
    expect(made.statusCode).toBe(200);
    const id = made.json().id;
    let all = (await get('/v1/admin/modifiers', adminCookie)).json();
    const g = all.groups.find((x: { id: number }) => x.id === id);
    expect(g.options.map((o: { name: string }) => o.name)).toEqual(['Rare', 'Medium']);
    expect(g.products.map((p: { plu: number }) => p.plu)).toEqual([237713]);
    const upd = await post(`/v1/admin/modifiers/${id}`, { name: 'Cooking', minChoices: 1, maxChoices: 1,
      options: [{ id: g.options[0].id, name: 'Rare', pricePence: 0, active: false }, { id: g.options[1].id, name: 'Medium', pricePence: 0 }, { name: 'Well done', pricePence: 0 }], plus: [] }, adminCookie);
    expect(upd.statusCode).toBe(200);
    all = (await get('/v1/admin/modifiers', adminCookie)).json();
    expect(all.groups.find((x: { id: number }) => x.id === id).products).toEqual([]);
    expect((await post(`/v1/admin/modifiers/${id}`, { name: 'Cooking', minChoices: 2, maxChoices: 1, options: [], plus: [] }, adminCookie)).statusCode).toBe(400);
    expect((await post('/v1/admin/modifiers', { name: 'X', minChoices: 0, maxChoices: 1, options: [], plus: [] })).statusCode).not.toBe(200);
    const note = all.notes[0];
    expect((await post('/v1/admin/notes', { notes: [{ id: note.id, appliesTo: note.applies_to, text: 'Sauce on side', active: true }, { appliesTo: 'Steaks', text: 'Butterflied' }] }, adminCookie)).statusCode).toBe(200);
    all = (await get('/v1/admin/modifiers', adminCookie)).json();
    expect(all.notes.some((n: { applies_to: string; text: string }) => n.applies_to === 'Steaks' && n.text === 'Butterflied')).toBe(true);
    const j = await owner.query(`select count(*)::int as n from journal where event like 'modifier.%'`);
    expect(j.rows[0].n).toBeGreaterThan(3);
  });

  it('sets a product as alcohol, its takeaway VAT and options, journaled', async () => {
    const p = (await get('/v1/admin/products/221413', adminCookie)).json().product;
    const r = await post('/v1/admin/products/221413', { name: p.name, vat: 'STD', course: 'drinks', station: 'bar', masterPricePence: p.master_price_pence, alcohol: true, takeawayVat: 'ZERO' }, adminCookie);
    expect(r.statusCode).toBe(200);
    const after = (await get('/v1/admin/products/221413', adminCookie)).json().product;
    expect(after).toMatchObject({ alcohol: true, takeaway_vat: 'ZERO' });
    expect((await owner.query(`select 1 from journal where event = 'product.flags' and (data->>'plu')::int = 221413`)).rowCount).toBe(1);
    await post('/v1/admin/products/221413', { name: p.name, vat: 'STD', course: 'drinks', station: 'bar', masterPricePence: p.master_price_pence, alcohol: false, takeawayVat: null }, adminCookie);
  });

  it('sets licensed hours, Challenge 25 and the service-charge PIN per site, and training per till', async () => {
    expect((await post('/v1/admin/sites/RUSTY/licence', { hours: [{ dow: 5, opens: '10:00', closes: '00:30' }, { dow: 6, opens: '10:00', closes: '00:30' }] }, adminCookie)).statusCode).toBe(200);
    expect((await post('/v1/admin/sites/RUSTY/licence', { hours: [{ dow: 5, opens: '25:00', closes: '00:30' }] }, adminCookie)).statusCode).toBe(400);
    const site = (await get('/v1/admin/sites', adminCookie)).json().sites.find((s: { code: string }) => s.code === 'RUSTY');
    expect(site.licence_hours).toEqual([{ dow: 5, opens: '10:00', closes: '00:30' }, { dow: 6, opens: '10:00', closes: '00:30' }]);
    expect((await post('/v1/admin/sites/RUSTY/licence', { hours: [] }, adminCookie)).statusCode).toBe(200);
    expect((await post('/v1/admin/sites/RUSTY', { legalName: null, address: null, phone: null, receiptFooter: null, vatNumber: null, serviceChargePercent: 10, challenge25: false, serviceRemovalPin: false }, adminCookie)).statusCode).toBe(200);
    expect((await owner.query(`select challenge25, service_removal_pin from site where code = 'RUSTY'`)).rows[0]).toEqual({ challenge25: false, service_removal_pin: false });

    const t = await till('RUSTY');
    const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    expect((await post(`/v1/admin/devices/${t.dev.id}`, { training: true }, adminCookie)).statusCode).toBe(409);
    await t.call('POST', `/v1/orders/${o.id}/close`);
    expect((await post(`/v1/admin/devices/${t.dev.id}`, { training: true }, adminCookie)).statusCode).toBe(200);
    expect((await t.call('GET', '/v1/me')).json().training).toBe(true);
    await post(`/v1/admin/devices/${t.dev.id}`, { training: false }, adminCookie);
    await post('/v1/admin/sites/RUSTY', { legalName: null, address: null, phone: null, receiptFooter: null, vatNumber: null, serviceChargePercent: 10, challenge25: true, serviceRemovalPin: true }, adminCookie);
  });

  it('lists refusals across sites', async () => {
    const t = await till('RUSTY');
    await t.call('POST', '/v1/refusals', { reason: 'drunk' });
    const r = (await get('/v1/admin/refusals?site=RUSTY', adminCookie)).json();
    expect(r.refusals[0]).toMatchObject({ site: 'RUSTY', reason: 'drunk' });
  });
});
