// Runs before each deploy (Railway pre-deploy step), as the database owner:
//  1. applies new migrations,
//  2. makes sure the reference data exists (sites, VAT codes; never staff or devices),
//  3. sets the restricted API role's password from EPOS_APP_DB_PASSWORD.
// The running API then connects as that restricted role, never as the owner.
import pg from 'pg';
import { migrate } from './migrate.js';
import { seed } from './seed.js';

const ownerUrl = process.env.DATABASE_OWNER_URL;
const appPassword = process.env.EPOS_APP_DB_PASSWORD;
if (!ownerUrl) throw new Error('DATABASE_OWNER_URL is not set');
if (!appPassword || appPassword.length < 32) throw new Error('EPOS_APP_DB_PASSWORD must be at least 32 characters');

const applied = await migrate(ownerUrl);
console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database up to date');
await seed(ownerUrl, { products: process.env.NODE_ENV !== 'production' });

const c = new pg.Client({ connectionString: ownerUrl });
await c.connect();
try {
  const { rows } = await c.query<{ sql: string }>(`select format('alter role epos_app with login password %L', $1::text) as sql`, [appPassword]);
  await c.query(rows[0]!.sql);
  console.log('API database role ready');
} finally {
  await c.end();
}
