// Master data: what the back office (cloud) owns and each site server copies.
//
// The cloud builds one snapshot per site (products, prices, staff, devices, layouts and
// settings for that site) and the site server applies it to its own database. The same
// list of tables drives both ends, so they cannot drift apart.
//
// Secrets never travel as the cloud holds them. A site gets its own keys, derived from the
// cloud's, and the PIN and device-token lookups made with those keys. Leaking one site PC
// therefore exposes only that site's lookups, not every PIN in the company.
import { createHash } from 'node:crypto';
import type pg from 'pg';

export interface MasterTable {
  name: string;
  /** Rows this site needs. $1 is the site id. */
  select: string;
  /** Columns the cloud owns; anything else on the row (e.g. a device's lock-out count) stays as the site has it. */
  cloudColumns?: string[];
  /** Rows the cloud no longer sends are removed (links such as "sells this product"). Other tables only ever change. */
  mirror?: boolean;
}

// In the order they are applied (things referred to come first).
export const MASTER_TABLES: MasterTable[] = [
  { name: 'vat_code', select: `select * from vat_code` },
  { name: 'vat_rate', select: `select * from vat_rate`, mirror: true },
  { name: 'till_layout', select: `select l.* from till_layout l where l.id = (select till_layout_id from site where id = $1)` },
  { name: 'site', select: `select * from site where id = $1` },
  { name: 'site_licence_hours', select: `select * from site_licence_hours where site_id = $1`, mirror: true },
  { name: 'product', select: `select * from product` },
  { name: 'product_allergen', select: `select * from product_allergen`, mirror: true },
  { name: 'modifier_group', select: `select * from modifier_group` },
  { name: 'modifier_option', select: `select * from modifier_option` },
  { name: 'product_modifier_group', select: `select * from product_modifier_group`, mirror: true },
  { name: 'site_product', select: `select * from site_product where site_id = $1`, mirror: true },
  { name: 'discount_rule', select: `select * from discount_rule` },
  { name: 'leat_link', select: `select * from leat_link`, mirror: true },
  { name: 'preset_note', select: `select * from preset_note` },
  {
    name: 'staff',
    // The site's own PIN lookup in place of the company-wide one. Someone without one yet
    // gets an unusable value until they next set or use their PIN.
    select: `select s.id, s.display_name, s.active, s.created_at, s.workforce_user_id,
                    coalesce(p.lookup, sha256(convert_to('no-site-pin:' || s.id, 'UTF8'))) as pin_lookup
               from staff s join staff_site ss on ss.staff_id = s.id and ss.site_id = $1
               left join staff_site_pin p on p.staff_id = s.id and p.site_id = $1`,
  },
  { name: 'staff_site', select: `select staff_id, site_id, role from staff_site where site_id = $1`, mirror: true },
  { name: 'printer', select: `select * from printer where site_id = $1` },
  {
    name: 'device',
    select: `select id, site_id, name, site_token_hash as token_hash, enrolled_at, revoked_at, created_at, kind, station,
                    receipt_printer_id, dojo_terminal_id, training
               from device where site_id = $1 and enrolled_at is not null`,
    cloudColumns: ['site_id', 'name', 'token_hash', 'enrolled_at', 'revoked_at', 'created_at', 'kind', 'station',
      'receipt_printer_id', 'dojo_terminal_id', 'training'],
  },
  { name: 'floor_area', select: `select * from floor_area where site_id = $1` },
  { name: 'dining_table', select: `select * from dining_table where site_id = $1` },
  { name: 'till_layout_page', select: `select p.* from till_layout_page p where p.layout_id = (select till_layout_id from site where id = $1)`, mirror: true },
  { name: 'till_layout_button', select: `select b.* from till_layout_button b join till_layout_page p on p.id = b.page_id
      where p.layout_id = (select till_layout_id from site where id = $1)`, mirror: true },
];

/** A key for one site, derived from a company-wide one. The cloud can always recompute it; the site never sees the original. */
export { siteKeyOf as siteKey } from '../lib/secrets.js';

export interface MasterSnapshot {
  site: string;
  version: string;
  keys: { pin: string; device: string };
  tables: Record<string, Record<string, unknown>[]>;
}

/** Builds a site's snapshot in the cloud. `version` changes whenever any of it does. */
export async function buildSnapshot(c: pg.PoolClient, siteId: number, keys: { pin: string; device: string }): Promise<MasterSnapshot> {
  const code = (await c.query<{ code: string }>(`select code from site where id = $1`, [siteId])).rows[0]!.code;
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const t of MASTER_TABLES) {
    const rows = (await c.query(`select coalesce(json_agg(x order by x::text), '[]') as rows from (${t.select}) x`, t.select.includes('$1') ? [siteId] : [])).rows[0].rows;
    tables[t.name] = rows;
  }
  const version = createHash('sha256').update(JSON.stringify(tables)).update(keys.pin).update(keys.device).digest('hex').slice(0, 32);
  return { site: code, version, keys, tables };
}

/**
 * Applies a snapshot to the site database, all or nothing. Runs as the database owner with
 * triggers off: these rows were already checked and journaled in the cloud when they were made.
 */
export async function applySnapshot(owner: pg.Client | pg.PoolClient, snap: MasterSnapshot): Promise<void> {
  const keys = await primaryKeys(owner);
  await owner.query('begin');
  try {
    await owner.query(`set local session_replication_role = replica`);
    for (const t of MASTER_TABLES) {
      const rows = snap.tables[t.name];
      if (!Array.isArray(rows)) throw new Error(`Snapshot is missing ${t.name}`);
      const pk = keys.get(t.name)!;
      const cols = t.cloudColumns ? [...pk, ...t.cloudColumns] : await columnsOf(owner, t.name, rows);
      const quoted = cols.map((c) => `"${c}"`).join(', ');
      const updates = cols.filter((c) => !pk.includes(c)).map((c) => `"${c}" = excluded."${c}"`);
      if (rows.length) {
        await owner.query(
          `insert into "${t.name}" (${quoted}) overriding system value
           select ${quoted} from json_populate_recordset(null::"${t.name}", $1::json)
           on conflict (${pk.map((c) => `"${c}"`).join(', ')}) do ${updates.length ? `update set ${updates.join(', ')}` : 'nothing'}`,
          [JSON.stringify(rows)]);
      }
      if (t.mirror) {
        const pkList = pk.map((c) => `"${c}"`).join(', ');
        await owner.query(
          `delete from "${t.name}" where (${pkList}) not in (select ${pkList} from json_populate_recordset(null::"${t.name}", $1::json))`,
          [JSON.stringify(rows)]);
      }
    }
    await owner.query(`insert into site_key (name, value) values ('pin', $1), ('device', $2), ('master_version', $3)
      on conflict (name) do update set value = excluded.value`, [snap.keys.pin, snap.keys.device, snap.version]);
    // Identity counters move past the copied ids, in case anything is ever made here.
    const ids = (await owner.query<{ t: string }>(
      `select c.relname as t from pg_attribute a join pg_class c on c.oid = a.attrelid
        where c.relname = any($1) and a.attname = 'id' and a.attidentity <> ''`, [MASTER_TABLES.map((t) => t.name)])).rows;
    for (const { t } of ids) {
      await owner.query(`select setval(pg_get_serial_sequence($1, 'id'), greatest((select coalesce(max(id), 0) from "${t}"), 1))`, [t]);
    }
    // A failed step above aborts the transaction; make sure that can never pass for success.
    const ok = (await owner.query<{ n: number }>(`select count(*)::int as n from site`)).rows[0]!.n;
    if (ok !== 1) throw new Error('Master data did not apply');
    await owner.query('commit');
  } catch (err) {
    await owner.query('rollback');
    throw err;
  }
}

async function primaryKeys(c: pg.Client | pg.PoolClient): Promise<Map<string, string[]>> {
  const rows = (await c.query<{ t: string; cols: string[] }>(
    `select i.indrelid::regclass::text as t, array_agg(a.attname::text order by array_position(i.indkey, a.attnum))::text[] as cols
       from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indisprimary and i.indrelid::regclass::text = any($1) group by 1`, [MASTER_TABLES.map((t) => t.name)])).rows;
  return new Map(rows.map((r) => [r.t, r.cols]));
}

async function columnsOf(c: pg.Client | pg.PoolClient, table: string, rows: Record<string, unknown>[]): Promise<string[]> {
  const real = (await c.query<{ column_name: string }>(
    `select column_name from information_schema.columns where table_schema = 'public' and table_name = $1`, [table])).rows.map((r) => r.column_name);
  const sent = new Set(rows.flatMap((r) => Object.keys(r)));
  // Only columns this database has and the cloud sent: a site one migration behind still applies cleanly.
  return real.filter((col) => sent.has(col) || !rows.length);
}
