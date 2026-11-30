// Reference data every environment needs (sites, VAT), plus a few real products from the
// Tevalis export for development. Never creates staff or devices in production.
import pg from 'pg';

const SITES: [number, string, string, string][] = [
  [1, 'BWAY', 'The Broadway', 'hotel'],
  [2, 'XKEYS', 'The Cross Keys', 'hotel'],
  [3, 'RUSTY', 'The Rusty Gun', 'pub'],
  [4, 'WELLY', 'The Wellington', 'hotel'],
  [5, 'FOREST', 'The Foresters', 'pub'],
  [6, 'DARRYS', "D'Arrys", 'restaurant'],
  [7, 'OCB', 'Old Cannon Brewery', 'hotel'],
  [8, 'JOLLY', 'The Jolly Sailor', 'hotel'],
  [9, 'CHEESE', 'The Cheesemonger', 'shop'],
];

// [plu, name, master pence, course, { siteCode: pence override }]
const PRODUCTS: [number, string, number, string, Record<string, number>][] = [
  [221413, 'Icon Coca Cola', 395, 'drinks', {}],
  [221513, 'Icon Coke Diet', 395, 'drinks', {}],
  [219213, 'Icon Coke Zero', 375, 'drinks', {}],
  [237713, 'Tempura Fish & Chips', 1850, 'large', { RUSTY: 1950, BWAY: 1895 }],
  [234513, 'Chocolate Fudge Brownie', 995, 'dessert', { BWAY: 895 }],
  [232613, '1Scp Clotted Cream', 250, 'dessert', {}],
  [395113, 'Mushy Peas', 150, 'large', {}],
];

export async function seed(ownerUrl: string, opts: { products: boolean }) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    for (const [id, code, name, type] of SITES) {
      await c.query(`insert into site (id, code, name, site_type) values ($1,$2,$3,$4) on conflict (id) do nothing`,
        [id, code, name, type]);
    }
    await c.query(`insert into vat_code (id, code, name) values
      (1,'STD','Standard'),(2,'ZERO','Zero rated'),(3,'NA','Not applicable'),(4,'RED','Reduced')
      on conflict (id) do nothing`);
    await c.query(`insert into vat_rate (vat_code_id, rate_bp, valid_from) values
      (1,2000,'2011-01-04'),(2,0,'2011-01-04'),(3,0,'2011-01-04'),(4,500,'2011-01-04')
      on conflict do nothing`);
    if (opts.products) {
      const sites = new Map((await c.query<{ id: number; code: string }>('select id, code from site')).rows.map((r) => [r.code, r.id]));
      for (const [plu, name, pence, course, overrides] of PRODUCTS) {
        const { rows } = await c.query<{ id: string }>(
          `insert into product (plu, name, vat_code_id, default_course, master_price_pence, station)
           values ($1,$2,1,$3,$4,$5) on conflict (plu) do update set plu = excluded.plu returning id`,
          [plu, name, course, pence, course === 'drinks' ? 'bar' : 'kitchen']);
        for (const [code, siteId] of sites) {
          await c.query(`insert into site_product (site_id, product_id, price_pence) values ($1,$2,$3) on conflict do nothing`,
            [siteId, rows[0]!.id, overrides[code] ?? null]);
        }
      }
    }
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    await c.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) throw new Error('DATABASE_OWNER_URL is not set');
  await seed(url, { products: process.env.NODE_ENV !== 'production' });
  console.log('Seeded');
}
