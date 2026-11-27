import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/db/seed.js';
import { ADMIN_URL, OWNER_URL } from './env.js';

export default async function setup() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query('drop database if exists epos_test with (force)');
  await admin.query('create database epos_test');
  await admin.end();
  await migrate(OWNER_URL);
  await seed(OWNER_URL, { products: true });
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  await owner.query(`alter role epos_app password 'test'`);
  await owner.end();
}
