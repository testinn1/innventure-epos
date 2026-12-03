// Turns a Tevalis "Product Bulk Update" export into Innventure products and site prices.
//
// Tevalis lists each sellable item (product + measure) once per price group: "Innventure"
// is the Home Office master price, and each site's group says which items that site sells and
// at what price. Each sellable item has its own PLU. Here a PLU is one product; a site sells
// it if its group lists it, and its price is stored only where it differs from the master.
import type pg from 'pg';
import { parseCsv } from './csv.js';

export const SITE_GROUPS: Record<string, string> = {
  Broadway: 'BWAY', 'Cross Keys': 'XKEYS', 'Rusty Gun': 'RUSTY', Wellington: 'WELLY', Foresters: 'FOREST',
  "D'arrys": 'DARRYS', 'Old Cannon': 'OCB', 'Jolly Sailor': 'JOLLY', Cheesemonger: 'CHEESE',
};
const MASTER_GROUP = 'Innventure';

// Not products in the new EPOS: service charge is built in, vouchers and loyalty are Leat,
// deposits come with card holds. Accommodation is rung in (typed price) so it reaches IndiCater.
const SKIP_TYPES = new Set(['Deposit', 'Service Charge Etc', 'Voucher', 'No Product Type']);
/** The most a typed accommodation price can be, until a manager changes it. */
export const ACCOMMODATION_MAX_PENCE = 300000;

const SMALL = new Set(['Small Plates', 'Nibbles', 'Breakfast']);
const DESSERT = new Set(['Desserts', 'Cakes']);
const NO_COURSE = new Set(['Modifiers']);

const VAT: Record<string, number> = { '20%': 1, Zero: 2, '5% Vat Kids': 4 };

export interface PlanProduct {
  plu: number; name: string; category: string; measure: string | null; vatCodeId: number;
  course: string; station: string; masterPence: number; exempt: boolean; soldByWeight: boolean; tevalisId: number;
  barcode: string | null; alcohol: boolean; accommodation: boolean; openPrice: boolean;
}
export interface Issue { kind: string; plu: string | null; name: string; detail: string }
export interface Plan {
  products: PlanProduct[];
  sitePrices: { site: string; plu: number; pence: number }[];
  issues: Issue[];
  summary: Record<string, number>;
}

const pence = (v: string) => Math.round(Number(v || '0') * 100);
const plu = (v: string) => { const s = v.replace(/"/g, '').trim(); return /^\d{1,9}$/.test(s) ? Number(s) : null; };

/** "125ml/750ml" -> "125ml", "568ml" -> "Pint", "284ml" -> "Half"; nothing for single items. */
export function shortMeasure(m: string): string | null {
  const t = m.trim();
  if (!t || t === 'Each' || t === 'No Measure') return null;
  if (t === '568ml') return 'Pint';
  if (t === '284ml') return 'Half';
  if (t === 'Kids 284ml') return 'Kids Half';
  return t.split('/')[0]!.trim();
}

function courseFor(type: string, group: string): { course: string; station: string } {
  if (type === 'Drinks') return group === 'Snacks' ? { course: 'none', station: 'bar' } : { course: 'drinks', station: 'bar' };
  if (type === 'Food') {
    if (NO_COURSE.has(group)) return { course: 'none', station: 'kitchen' };
    if (SMALL.has(group)) return { course: 'small', station: 'kitchen' };
    if (DESSERT.has(group)) return { course: 'dessert', station: 'kitchen' };
    return { course: 'large', station: 'kitchen' };
  }
  return { course: 'none', station: 'none' }; // cheese, retail, gelato: sold over the counter
}

export function buildPlan(csvText: string): Plan {
  const rows = parseCsv(csvText);
  if (!rows.length || !('PLU' in rows[0]!) || !('PriceGroup' in rows[0]!)) {
    throw new Error('This does not look like a Tevalis product export (no PLU or PriceGroup column)');
  }
  const issues: Issue[] = [];
  const products = new Map<number, PlanProduct>();
  const itemKey = new Map<number, string>(); // plu -> productId|measure, to spot shared PLUs
  const sitePrices: Plan['sitePrices'] = [];
  const reported = new Set<string>();
  const once = (k: string, i: Issue) => { if (!reported.has(k)) { reported.add(k); issues.push(i); } };

  // Product-level details are only on one row per product; collect them first.
  const flags = new Map<string, Record<string, string>>();
  for (const r of rows) if (r.AllowDiscount) flags.set(r.ProductID!, r);
  // Barcodes sit on whichever price-group row has one; each barcode may belong to one product only.
  const barcodes = new Map<string, string>();
  for (const r of rows) {
    const b = (r.BarCode ?? '').replace(/\D/g, '');
    if (/^\d{8,14}$/.test(b) && !barcodes.has(r.ProductID!)) barcodes.set(r.ProductID!, b);
  }
  const barcodeUsed = new Map<string, number>();

  // Master rows first, so site rows can be checked against them.
  const ordered = [...rows].sort((a, b) => Number(b.PriceGroup === MASTER_GROUP) - Number(a.PriceGroup === MASTER_GROUP));
  for (const r of ordered) {
    const type = (r.ProductType ?? '').trim();
    const name = (r.ProductName ?? '').trim();
    const measure = shortMeasure(r.Measure ?? '');
    const display = measure ? `${name} ${measure}` : name;
    const key = `${r.ProductID}|${r.Measure}`;
    if (SKIP_TYPES.has(type)) {
      once(`skip:${key}`, { kind: 'Not imported', plu: plu(r.PLU ?? '')?.toString() ?? null, name: display, detail: `${type} is handled outside the EPOS` });
      continue;
    }
    const code = plu(r.PLU ?? '');
    if (code === null) {
      once(`noplu:${key}`, { kind: 'No PLU', plu: null, name: display, detail: 'Skipped: give it a PLU in Tevalis or add it here' });
      continue;
    }
    const prior = itemKey.get(code);
    if (prior && prior !== key) {
      once(`dup:${code}:${key}`, { kind: 'Shared PLU', plu: String(code), name: display, detail: `PLU already used by ${products.get(code)?.name}; skipped` });
      continue;
    }
    const isMaster = r.PriceGroup === MASTER_GROUP;
    if (!products.has(code)) {
      const f = flags.get(r.ProductID!) ?? r;
      const vatText = (r.VATRate ?? '').trim();
      const vat = VAT[vatText];
      if (vat === undefined) once(`vat:${code}`, { kind: 'VAT', plu: String(code), name: display, detail: `Unknown VAT "${vatText}", set to Standard 20%` });
      if (vat === 2 && type === 'Food') once(`zerofood:${code}`, { kind: 'VAT', plu: String(code), name: display, detail: 'Food at zero VAT, as in Tevalis; check with SJM' });
      if (vat === 4) once(`kidsvat:${code}`, { kind: 'VAT', plu: String(code), name: display, detail: 'Imported at 5% as in Tevalis; check with SJM' });
      const { course, station } = courseFor(type, (r.ProductGroup ?? '').trim());
      products.set(code, {
        plu: code, name: display.slice(0, 80), category: (r.ProductGroup ?? '').trim().slice(0, 60), measure,
        vatCodeId: vat ?? 1, course, station, masterPence: isMaster ? pence(r.GrossSellPrice ?? '0') : 0,
        exempt: f.ServiceChargeExempt === 'True' || type === 'Accommodation', soldByWeight: f.SellByWeight === 'True', tevalisId: Number(r.ProductID),
        alcohol: f.IsAlcohol === 'True',
        barcode: null,
        // Rooms: price typed on the till (eviivo has it), no service charge. A fixed-price
        // extra such as a Z bed keeps its price.
        accommodation: type === 'Accommodation',
        openPrice: type === 'Accommodation' && (!isMaster || pence(r.GrossSellPrice ?? '0') === 0),
      });
      const bc = barcodes.get(r.ProductID!);
      if (bc) {
        const other = barcodeUsed.get(bc);
        if (other !== undefined) once(`bc:${bc}`, { kind: 'Shared barcode', plu: String(code), name: display, detail: `Barcode ${bc} already on PLU ${other}; left off` });
        else { barcodeUsed.set(bc, code); products.get(code)!.barcode = bc; }
      }
      itemKey.set(code, key);
      if (!isMaster) once(`nomaster:${code}`, { kind: 'No master price', plu: String(code), name: display, detail: 'Not in the Innventure price group; master price set to £0, site prices kept' });
      else if (pence(r.GrossSellPrice ?? '0') === 0 && type !== 'Accommodation') once(`zero:${code}`, { kind: 'Zero master price', plu: String(code), name: display, detail: 'Master price is £0; sites without their own price will sell it free' });
    }
    if (!isMaster) {
      const site = SITE_GROUPS[r.PriceGroup ?? ''];
      if (!site) { once(`group:${r.PriceGroup}`, { kind: 'Unknown price group', plu: null, name: r.PriceGroup ?? '', detail: 'Skipped' }); continue; }
      sitePrices.push({ site, plu: code, pence: pence(r.GrossSellPrice ?? '0') });
    }
  }
  const list = [...products.values()];
  return {
    products: list, sitePrices, issues,
    summary: {
      products: list.length,
      sitePrices: sitePrices.length,
      siteOverrides: sitePrices.filter((s) => s.pence !== products.get(s.plu)!.masterPence).length,
      issues: issues.length,
    },
  };
}

/**
 * Applies a plan in the caller's transaction (which must carry a manager session). Products
 * are created or updated by PLU; each site then sells exactly the items its price group
 * lists, and items it no longer lists are switched off there (never deleted).
 */
export async function applyPlan(c: pg.PoolClient, plan: Plan) {
  const p = plan.products;
  const changed = await c.query(
    `insert into product (plu, name, category, measure, vat_code_id, default_course, station, master_price_pence,
                          service_charge_exempt, sold_by_weight, tevalis_product_id, barcode, alcohol,
                          accommodation, open_price, open_price_max_pence)
     select x.*, case when x.op then ${ACCOMMODATION_MAX_PENCE} end
       from unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::smallint[], $6::text[], $7::text[],
                   $8::int[], $9::bool[], $10::bool[], $11::int[], $12::text[], $13::bool[], $14::bool[], $15::bool[])
            as x(plu, name, category, measure, vat, course, station, master, exempt, weight, tid, barcode, alcohol, acc, op)
     on conflict (plu) do update set name = excluded.name, category = excluded.category, measure = excluded.measure,
       vat_code_id = excluded.vat_code_id, default_course = excluded.default_course, station = excluded.station,
       master_price_pence = excluded.master_price_pence, service_charge_exempt = excluded.service_charge_exempt,
       sold_by_weight = excluded.sold_by_weight, tevalis_product_id = excluded.tevalis_product_id, barcode = excluded.barcode, alcohol = excluded.alcohol, active = true,
       accommodation = excluded.accommodation,
       -- A limit a manager has set stays; a product newly marked typed-price gets the default.
       open_price = product.open_price or excluded.open_price,
       open_price_max_pence = coalesce(product.open_price_max_pence, excluded.open_price_max_pence)
     where (product.name, product.category, product.measure, product.vat_code_id, product.default_course, product.station,
            product.master_price_pence, product.service_charge_exempt, product.sold_by_weight, product.barcode, product.alcohol, product.active, product.accommodation, product.open_price)
       is distinct from (excluded.name, excluded.category, excluded.measure, excluded.vat_code_id, excluded.default_course,
            excluded.station, excluded.master_price_pence, excluded.service_charge_exempt, excluded.sold_by_weight, excluded.barcode, excluded.alcohol, true,
            excluded.accommodation, product.open_price or excluded.open_price)
     returning (xmax = 0) as inserted`,
    [p.map((x) => x.plu), p.map((x) => x.name), p.map((x) => x.category), p.map((x) => x.measure),
     p.map((x) => x.vatCodeId), p.map((x) => x.course), p.map((x) => x.station), p.map((x) => x.masterPence),
     p.map((x) => x.exempt), p.map((x) => x.soldByWeight), p.map((x) => x.tevalisId), p.map((x) => x.barcode), p.map((x) => x.alcohol), p.map((x) => x.accommodation), p.map((x) => x.openPrice)]);

  const sp = plan.sitePrices;
  const siteRows = await c.query(
    `with incoming as (
       select s.id as site_id, pr.id as product_id,
              case when x.pence = pr.master_price_pence then null else x.pence end as price
         from unnest($1::text[], $2::int[], $3::int[]) as x(site, plu, pence)
         join site s on s.code = x.site join product pr on pr.plu = x.plu)
     insert into site_product (site_id, product_id, price_pence, available)
     select site_id, product_id, price, true from incoming
     on conflict (site_id, product_id) do update set price_pence = excluded.price_pence, available = true
     where (site_product.price_pence, site_product.available) is distinct from (excluded.price_pence, true)
     returning site_id`,
    [sp.map((x) => x.site), sp.map((x) => x.plu), sp.map((x) => x.pence)]);

  const sitesInFile = [...new Set(sp.map((x) => x.site))];
  const switchedOff = await c.query(
    `update site_product sp set available = false
       from site s
      where s.id = sp.site_id and s.code = any($1::text[]) and sp.available
        and not exists (select 1 from unnest($2::text[], $3::int[]) as x(site, plu)
                        join product pr on pr.plu = x.plu where x.site = s.code and pr.id = sp.product_id)
     returning sp.site_id`, [sitesInFile, sp.map((x) => x.site), sp.map((x) => x.plu)]);

  return {
    productsCreated: changed.rows.filter((r) => r.inserted).length,
    productsUpdated: changed.rows.filter((r) => !r.inserted).length,
    sitePricesChanged: siteRows.rowCount ?? 0,
    switchedOff: switchedOff.rowCount ?? 0,
  };
}
