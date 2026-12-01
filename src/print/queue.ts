import type pg from 'pg';
import type { Language } from './escpos.js';
import { awayTicket, sendTicket, type TicketInfo, type TicketLine, voidTicket } from './tickets.js';

interface Printer { id: string; station: string; language: Language; columns: number }

const tableName = (label: string | null, type: string) =>
  label ? (/^\d+$/.test(label) ? `Table ${label}` : label) : type === 'bar' ? 'Bar' : 'Takeaway';

async function context(c: pg.PoolClient, orderId: string) {
  const { rows } = await c.query<{ table_label: string | null; order_type: string; server: string | null; allergies: string[]; training: boolean }>(
    `select o.table_label, o.order_type, (select display_name from staff where id = app_staff()) as server, o.allergies, o.training
       from guest_order o where o.id = $1`, [orderId]);
  const o = rows[0]!;
  const printers = (await c.query<Printer>(
    `select id, station, language, columns from printer where active and station in ('kitchen', 'bar') order by name`)).rows;
  const table = tableName(o.table_label, o.order_type);
  return { table: o.training ? `TRAINING ${table}` : table, server: o.server ?? '', printers, allergies: o.allergies ?? [] };
}

async function linesByStation(c: pg.PoolClient, lineIds: string[], allergies: string[]) {
  const { rows } = await c.query<TicketLine & { station: string; id: string; modifiers: { name: string }[]; contains: string[] }>(
    `select l.id, l.qty, l.name, l.note, l.course, l.seat, (l.away_at is not null) as called, p.station, l.modifiers,
            coalesce(pa.contains, '{}') || coalesce(pa.may_contain, '{}') as contains
       from order_line l join product p on p.id = l.product_id left join product_allergen pa on pa.plu = l.plu
      where l.id = any($1::uuid[]) order by l.added_at, l.id`, [lineIds]);
  const tagged = new Set(allergies.map((a) => a.toLowerCase()));
  const by = new Map<string, TicketLine[]>();
  for (const r of rows) {
    if (!by.has(r.station)) by.set(r.station, []);
    // Items holding (or that may hold) the guest's allergen are marked against the item too.
    const hits = [...new Set(r.contains.filter((a) => tagged.has(a.toLowerCase())))];
    by.get(r.station)!.push({ qty: r.qty, name: r.name, note: r.note, course: r.course, called: r.called, seat: r.seat,
      mods: (r.modifiers ?? []).map((m) => m.name), allergens: hits });
  }
  return by;
}

async function enqueue(c: pg.PoolClient, printerId: string, kind: string, orderId: string, body: Buffer) {
  await c.query(`insert into print_job (site_id, printer_id, kind, order_id, body) values (app_site(), $1, $2, $3, $4)`,
    [printerId, kind, orderId, body]);
}

/**
 * Queues tickets for every kitchen and bar printer whose station has items. Runs in the
 * same transaction as the send, call or void, so a ticket is queued if and only if the
 * change happened.
 */
export async function queueTickets(c: pg.PoolClient, orderId: string, kind: 'send' | 'away' | 'void',
  lineIds: string[], extra: { course?: string; reason?: string } = {}) {
  if (lineIds.length === 0) return 0;
  const ctx = await context(c, orderId);
  const groups = await linesByStation(c, lineIds, ctx.allergies);
  let queued = 0;
  for (const p of ctx.printers) {
    const lines = groups.get(p.station);
    if (!lines?.length) continue;
    const info: TicketInfo = { table: ctx.table, server: ctx.server, at: new Date(), station: p.station, language: p.language, columns: p.columns, allergies: ctx.allergies };
    const body = kind === 'send' ? sendTicket(info, lines)
      : kind === 'away' ? awayTicket(info, extra.course!, lines)
      : voidTicket(info, lines[0]!, extra.reason ?? '');
    await enqueue(c, p.id, kind, orderId, body);
    queued++;
  }
  return queued;
}
