// Receipts and end-of-day reads: the VAT maths, what a receipt must show, and that a Z read
// cannot be faked, skipped round or changed.
import { afterAll, describe, expect, it } from 'vitest';
import { addPrinter } from '../src/admin.js';
import { Doc, toText } from '../src/print/escpos.js';
import { vatSummary } from '../src/print/tickets.js';
import { getApp, key, owner, payByCard, pool, till } from './helpers.js';

const COKE = 221413;   // £3.95, 20%
const FISH = 237713;   // £18.50 master, 20%
const SITE = 'DARRYS';

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

await owner.query(`update site set legal_name = 'Innventure Ltd', address = '1 High Street, Letchworth SG6 1AA',
  vat_number = 'GB123456789', receipt_footer = 'Thank you for visiting' where code = $1`, [SITE]);
await addPrinter(owner as never, SITE, 'Bar receipt', 'receipt', '192.168.1.60', 'escpos', 48, 'Epson TM-T20III');
// X and Z reads run at their own site, so other tests' bills do not change the day's figures.
const ZSITE = 'XKEYS';
await addPrinter(owner as never, ZSITE, 'Bar receipt', 'receipt', '192.168.1.61', 'escpos', 48, 'Epson TM-T20III');

type Till = Awaited<ReturnType<typeof till>>;
async function paidTable(t: Till, items: [number, number][], tender: 'cash' | 'card' = 'cash') {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: `R${key().slice(0, 6)}` })).json();
  let cur = o;
  for (const [plu, qty] of items) cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty })).json();
  if (tender === 'cash') {
    await t.call('POST', `/v1/orders/${o.id}/payments`,
      { idempotencyKey: key(), tender, amountPence: cur.due_pence, tenderedPence: Math.ceil(cur.due_pence / 1000) * 1000 });
  } else {
    const r = await payByCard(t, o.id, cur.due_pence);
    if (r.attempt.status !== 'approved') throw new Error(`card not approved: ${JSON.stringify(r.attempt)}`);
  }
  return (await t.call('POST', `/v1/orders/${o.id}/close`)).json();
}
async function lastPrint(kind: string) {
  const r = await owner.query(`select body from print_job where kind = $1 order by id desc limit 1`, [kind]);
  return toText(r.rows[0].body);
}

describe('VAT', () => {
  it('works VAT out of VAT-inclusive prices, per rate', () => {
    const s = vatSummary([
      { qty: 1, name: 'Fish', total_pence: 1950, vat_code: 'STD', vat_rate_bp: 2000 },
      { qty: 2, name: 'Coke', total_pence: 790, vat_code: 'STD', vat_rate_bp: 2000 },
      { qty: 1, name: 'Kids meal', total_pence: 795, vat_code: 'RED', vat_rate_bp: 500 },
      { qty: 1, name: 'Bread', total_pence: 300, vat_code: 'ZERO', vat_rate_bp: 0 },
    ]);
    expect(s[0]).toMatchObject({ rate_bp: 2000, gross: 2740, vat: 457, net: 2283 }); // 2740 / 6
    expect(s[1]).toMatchObject({ rate_bp: 500, gross: 795, vat: 38 });              // 795 / 21
    expect(s[2]).toMatchObject({ rate_bp: 0, gross: 300, vat: 0 });
  });
});

describe('receipt logo', () => {
  it('sends a 1-bit image with the ESC/POS raster command, centred, on thermal printers only', () => {
    const bits = Buffer.alloc(4 * 3, 0xff); // 32 x 3 dots, all black
    const thermal = new Doc(48, 'escpos').image(bits, 32, 3).build();
    const header = Buffer.from([0x1b, 0x61, 0x01, 0x1d, 0x76, 0x30, 0x00, 4, 0, 3, 0]);
    expect(thermal.includes(header)).toBe(true);
    expect(thermal.includes(Buffer.concat([header, bits]))).toBe(true);
    expect(toText(thermal)).toContain('[image 32x3]');
    const impact = new Doc(40, 'escpos-impact').image(bits, 32, 3).build();
    expect(impact.includes(Buffer.from([0x1d, 0x76, 0x30]))).toBe(false);
  });

  it('prints the site logo above the receipt heading', async () => {
    const logo = Buffer.alloc(8 * 20, 0xaa);
    await owner.query(`update site set logo_bitmap = $2, logo_width = 64, logo_height = 20 where code = $1`, [SITE, logo]);
    const t = await till(SITE);
    const o = await paidTable(t, [[COKE, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/receipt`);
    const text = await lastPrint('receipt');
    expect(text.indexOf('[image 64x20]')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('[image 64x20]')).toBeLessThan(text.indexOf('VAT No.'));
    await owner.query(`update site set logo_bitmap = null, logo_width = null, logo_height = null where code = $1`, [SITE]);
  });

  it('the database only accepts a correctly shaped bitmap', async () => {
    await expect(owner.query(`update site set logo_bitmap = '\\x00ff', logo_width = 12, logo_height = 1 where code = $1`, [SITE])).rejects.toThrow(/logo_shape/);
    await expect(owner.query(`update site set logo_bitmap = '\\x00ff', logo_width = 8, logo_height = 1 where code = $1`, [SITE])).rejects.toThrow(/logo_shape/);
  });
});

describe('receipts', () => {
  it('prints a bill before payment that says it is not a VAT receipt', async () => {
    const t = await till(SITE);
    const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: '7' })).json();
    await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: FISH, qty: 1 });
    expect((await t.call('POST', `/v1/orders/${o.id}/receipt`)).statusCode).toBe(200);
    const text = await lastPrint('receipt');
    expect(text).toContain('TOTAL TO PAY');
    expect(text).toContain('This is not a VAT receipt');
    expect(text).not.toContain('VAT No.');
    const ref = (await t.call('GET', `/v1/orders/${o.id}`)).json().bill_ref;
    expect(ref).toMatch(new RegExp(`^${SITE}-\\d+$`));
    expect(text).toContain(`Bill ${ref}`);
  });

  it('prints a VAT receipt with the business details, VAT by rate and optional service', async () => {
    const t = await till(SITE);
    const o = await paidTable(t, [[FISH, 1], [COKE, 2]]); // 1850 + 790 = 2640, service 264
    expect((await t.call('POST', `/v1/orders/${o.id}/receipt`)).statusCode).toBe(200);
    const text = await lastPrint('receipt');
    for (const s of ['Innventure Ltd', '1 High Street, Letchworth', 'VAT No. GB123456789', 'TOTAL PAID', '£29.04',
      'Service charge 10% (optional)', '£2.64', 'A 20% on £26.40', 'VAT £4.40', 'Thank you for visiting', 'Change']) {
      expect(text).toContain(s);
    }
    expect(text).not.toContain('not a VAT receipt');
  });

  it('says so when the till has no receipt printer', async () => {
    const t = await till('CHEESE');
    const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const r = await t.call('POST', `/v1/orders/${o.id}/receipt`);
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toContain('No receipt printer');
  });
});

describe('X and Z reads', () => {
  it('only supervisors see an X read and only managers can do a Z read', async () => {
    const team = await till(ZSITE, 'team');
    expect((await team.call('GET', '/v1/reports/x')).statusCode).toBe(403);
    expect((await team.call('POST', '/v1/reports/z', { countedPence: 0 })).statusCode).toBe(403);
    const sup = await till(ZSITE, 'supervisor');
    expect((await sup.call('GET', '/v1/reports/x')).statusCode).toBe(200);
    expect((await sup.call('POST', '/v1/reports/z', { countedPence: 0 })).statusCode).toBe(403);
  });

  it('will not close the day with a bill still open', async () => {
    const mgr = await till(ZSITE, 'manager');
    const o = (await mgr.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const r = await mgr.call('POST', '/v1/reports/z', { countedPence: 0 });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toContain('open bill');
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
  });

  it('totals the day from the bills, needs a reason for any cash difference, then starts afresh', async () => {
    const mgr = await till(ZSITE, 'manager');
    // Clear anything earlier tests left, so this period is exactly what follows.
    const pre = (await mgr.call('GET', '/v1/reports/x')).json();
    await mgr.call('POST', '/v1/reports/z', { countedPence: pre.cash_pence });

    await paidTable(mgr, [[FISH, 2]]);            // 3700 + 370 service, cash
    await paidTable(mgr, [[COKE, 1]], 'card');    // 395 + 40 service, card
    const o = (await mgr.call('POST', '/v1/orders', { orderType: 'table', tableLabel: 'V1' })).json();
    const withLine = (await mgr.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: COKE, qty: 1 })).json();
    await mgr.call('POST', `/v1/orders/${o.id}/lines/${withLine.lines[0].id}/void`, { reason: 'Rung in twice' });
    await mgr.call('POST', `/v1/orders/${o.id}/close`);
    await mgr.call('POST', '/v1/drawer/no-sale', { reason: 'Change for float' });

    const x = (await mgr.call('GET', '/v1/reports/x')).json();
    expect(x).toMatchObject({ bills: 3, items_pence: 4095, service_pence: 410, total_pence: 4505, cash_pence: 4070, no_sales: 1 });
    expect(x.voids).toEqual({ count: 1, pence: 395 });
    expect(x.vat).toEqual([{ code: 'STD', rate_bp: 2000, gross_pence: 4095, vat_pence: 683, net_pence: 3412 }]);
    expect(x.payments).toEqual([{ tender: 'card', count: 1, pence: 435 }, { tender: 'cash', count: 1, pence: 4070 }]);

    const short = await mgr.call('POST', '/v1/reports/z', { countedPence: 4000 });
    expect(short.statusCode).toBe(409);
    expect(short.json().message).toContain('£0.70');
    const z = (await mgr.call('POST', '/v1/reports/z', { countedPence: 4000, reason: 'Gave wrong change, table 4' })).json();
    expect(z).toMatchObject({ cash_expected: 4070, cash_counted: 4000, variance: -70, printed: true });
    expect(z.totals.total_pence).toBe(4505);

    const printed = await lastPrint('report');
    for (const s of [`Z READ ${z.number}`, 'Total takings', '£45.05', 'Difference', '-£0.70', 'Gave wrong change']) expect(printed).toContain(s);

    // The next period starts empty, and numbers follow on.
    expect((await mgr.call('GET', '/v1/reports/x')).json()).toMatchObject({ bills: 0, total_pence: 0 });
    const next = (await mgr.call('POST', '/v1/reports/z', { countedPence: 0 })).json();
    expect(next.number).toBe(z.number + 1);
  });

  it('a Z read cannot be changed, deleted or made any other way', async () => {
    await expect(owner.query(`update z_report set cash_counted = 99999`)).rejects.toThrow(/not allowed/);
    await expect(owner.query(`delete from z_report`)).rejects.toThrow(/not allowed/);
    await expect(pool.query(`insert into z_report (site_id, number, from_at, to_at, totals, cash_expected, cash_counted, variance, made_by, made_on)
      values (6, 999, now(), now(), '{}', 0, 0, 0, 1, gen_random_uuid())`)).rejects.toMatchObject({ code: '42501' });
    const j = await owner.query(`select count(*)::int as n from journal where event = 'z.report'`);
    expect(j.rows[0].n).toBeGreaterThanOrEqual(3);
  });
});
