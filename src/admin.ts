// Admin tasks run from a trusted machine with the owner database URL, not over the API.
//   npm run admin -- device:create RUSTY "Bar till 1"
//   npm run admin -- screen:create RUSTY "Pass screen" kitchen      (kitchen or bar)
//   npm run admin -- hub:create RUSTY "Office PC"
//   npm run admin -- printer:add RUSTY "Kitchen" kitchen 192.168.1.50 impact 40 "Bixolon SRP-275III"
//   npm run admin -- printer:test RUSTY "Kitchen"
//   npm run admin -- staff:create "Sam Smith" RUSTY team
//   npm run admin -- device:revoke <device-id>
import { randomInt } from 'node:crypto';
import pg from 'pg';
import { enrolmentCode, keyedHash , storeSitePins } from './lib/secrets.js';
import { testTicket } from './print/tickets.js';

const ROLES = ['team', 'supervisor', 'manager', 'admin'];

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export async function createDevice(c: pg.ClientBase, devicePepper: string, siteCode: string, name: string,
  station: 'kitchen' | 'bar' | null = null, hub = false) {
  const code = enrolmentCode();
  const { rows } = await c.query<{ id: string }>(
    `insert into device (site_id, name, enrol_code_hash, enrol_expires_at, kind, station)
     select id, $2, $3, now() + interval '15 minutes', $4, $5 from site where code = $1 and active returning id`,
    [siteCode, name, keyedHash(devicePepper, `enrol:${code}`), hub ? 'hub' : station ? 'kitchen' : 'till', station]);
  if (!rows[0]) throw new Error(`No active site ${siteCode}`);
  return { deviceId: rows[0].id, code };
}

export async function createStaff(c: pg.ClientBase, pinPepper: string, name: string, siteCode: string, role: string, pin?: string) {
  if (!ROLES.includes(role)) throw new Error(`Role must be one of ${ROLES.join(', ')}`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const p = pin ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    const res = await c.query<{ id: string }>(
      `insert into staff (display_name, pin_lookup) values ($1, $2) on conflict (pin_lookup) do nothing returning id`,
      [name, keyedHash(pinPepper, p)]);
    if (!res.rows[0]) {
      if (pin) throw new Error('That PIN is already in use');
      continue;
    }
    const site = await c.query(
      `insert into staff_site (staff_id, site_id, role) select $1, id, $3 from site where code = $2 returning site_id`,
      [res.rows[0].id, siteCode, role]);
    if (!site.rows[0]) throw new Error(`No site ${siteCode}`);
    await storeSitePins(c, pinPepper, Number(res.rows[0].id), p);
    return { staffId: Number(res.rows[0].id), pin: p };
  }
  throw new Error('Could not find a free PIN');
}

export async function addPrinter(c: pg.ClientBase, siteCode: string, name: string, station: string, host: string,
  language: 'escpos' | 'escpos-impact', columns: number, model: string | null) {
  const { rows } = await c.query<{ id: string }>(
    `insert into printer (site_id, name, station, host, language, columns, model)
     select id, $2, $3, $4::inet, $5, $6, $7 from site where code = $1 returning id`,
    [siteCode, name, station, host, language, columns, model]);
  if (!rows[0]) throw new Error(`No site ${siteCode}`);
  return rows[0].id;
}

export async function testPrint(c: pg.ClientBase, siteCode: string, name: string) {
  const { rows } = await c.query<{ id: string; site_id: number; station: string; language: 'escpos' | 'escpos-impact'; columns: number }>(
    `select p.id, p.site_id, p.station, p.language, p.columns from printer p join site s on s.id = p.site_id
      where s.code = $1 and p.name = $2`, [siteCode, name]);
  const p = rows[0];
  if (!p) throw new Error('No such printer');
  const body = testTicket({ table: '', server: '', at: new Date(), station: p.station, language: p.language, columns: p.columns }, name);
  await c.query(`insert into print_job (site_id, printer_id, kind, body) values ($1, $2, 'test', $3)`, [p.site_id, p.id, body]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  const c = new pg.Client({ connectionString: need('DATABASE_OWNER_URL') });
  await c.connect();
  try {
    if (cmd === 'device:create' && args.length === 2) {
      const r = await createDevice(c, need('DEVICE_TOKEN_PEPPER'), args[0]!, args[1]!);
      console.log(`Device ${r.deviceId}\nEnrolment code (valid 15 minutes, once): ${r.code}`);
    } else if (cmd === 'screen:create' && args.length === 3 && ['kitchen', 'bar'].includes(args[2]!)) {
      const r = await createDevice(c, need('DEVICE_TOKEN_PEPPER'), args[0]!, args[1]!, args[2] as 'kitchen' | 'bar');
      console.log(`Screen ${r.deviceId}\nEnrolment code (valid 15 minutes, once): ${r.code}`);
    } else if (cmd === 'hub:create' && args.length === 2) {
      const r = await createDevice(c, need('DEVICE_TOKEN_PEPPER'), args[0]!, args[1]!, null, true);
      console.log(`Hub ${r.deviceId}\nEnrolment code (valid 15 minutes, once): ${r.code}`);
    } else if (cmd === 'printer:add' && args.length >= 4) {
      const [site, name, station, host, kind, columns, model] = args;
      const r = await addPrinter(c, site!, name!, station!, host!, kind === 'impact' ? 'escpos-impact' : 'escpos',
        columns ? Number(columns) : kind === 'impact' ? 40 : 48, model ?? null);
      console.log(`Printer ${r}`);
    } else if (cmd === 'printer:test' && args.length === 2) {
      await testPrint(c, args[0]!, args[1]!);
      console.log('Test page queued');
    } else if (cmd === 'device:revoke' && args.length === 1) {
      const r = await c.query(`update device set revoked_at = now() where id = $1 and revoked_at is null`, [args[0]]);
      console.log(r.rowCount ? 'Revoked' : 'No such active device');
    } else if (cmd === 'staff:create' && args.length === 3) {
      const r = await createStaff(c, need('PIN_PEPPER'), args[0]!, args[1]!, args[2]!);
      console.log(`Staff ${r.staffId}\nPIN (tell them in person, shown once): ${r.pin}`);
    } else {
      console.log('Usage: device:create <SITE> <name> | screen:create <SITE> <name> kitchen|bar | hub:create <SITE> <name> | printer:add <SITE> <name> kitchen|bar|receipt <ip> [impact|thermal] [columns] [model] | printer:test <SITE> <name> | device:revoke <id> | staff:create <name> <SITE> <role>');
      process.exitCode = 1;
    }
  } finally {
    await c.end();
  }
}
