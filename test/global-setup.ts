import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/db/seed.js';
import { ADMIN_URL, TEMPLATE_DB, TEMPLATE_URL } from './env.js';

export default async function setup() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await dropFileDatabases(admin);
  await admin.query(`drop database if exists ${TEMPLATE_DB} with (force)`);
  await admin.query(`create database ${TEMPLATE_DB}`);
  await admin.end();
  await migrate(TEMPLATE_URL);
  await seed(TEMPLATE_URL, { products: true });
  const owner = new pg.Client({ connectionString: TEMPLATE_URL });
  await owner.connect();
  await owner.query(`alter role epos_app password 'test'`);
  await owner.end();
  return async () => {
    const c = new pg.Client({ connectionString: ADMIN_URL });
    await c.connect();
    await dropFileDatabases(c);
    await c.end();
  };
}

async function dropFileDatabases(c: pg.Client) {
  const { rows } = await c.query<{ datname: string }>(`select datname from pg_database where datname like 'epos\_t\_%'`);
  for (const r of rows) await c.query(`drop database if exists ${r.datname} with (force)`);
}
