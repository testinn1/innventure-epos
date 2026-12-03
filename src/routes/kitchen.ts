import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Auth } from '../auth.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

const Bump = z.object({ orderId: z.uuid(), course: z.enum(['none', 'drinks', 'small', 'large', 'dessert']) }).strict();

interface Row {
  order_id: string; table_label: string | null; order_type: string; line_id: string; qty: number; name: string;
  note: string | null; course: string; status: string; away_at: string | null; sent_at: string; server: string;
  allergies: string[]; modifiers: { name: string }[]; contains: string[]; seat: number | null;
}

// Kitchen screens: read their own site's food (or bar's drinks) and mark it done. Nothing else.
export async function kitchenRoutes(app: FastifyInstance, opts: { pool: pg.Pool; auth: Auth }) {
  const { pool, auth } = opts;
  app.addHook('preHandler', auth.kitchenHook);
  const ctx = (req: FastifyRequest) => ({ siteId: req.device!.siteId, deviceId: req.device!.id });

  app.get('/v1/kitchen', async (req) => withTx(pool, ctx(req), async (c) => {
    // Everything sent and not yet done, from bills sent in the last 12 hours. Voids made
    // after sending stay visible, struck through, so the kitchen knows to stop.
    const { rows } = await c.query<Row>(
      `select l.order_id, o.table_label, o.order_type, l.id as line_id, l.qty, l.name, l.note, l.course, l.status,
              l.away_at, l.sent_at, s.display_name as server, o.allergies, l.modifiers, l.seat,
              (select coalesce(pa.contains, '{}') || coalesce(pa.may_contain, '{}') from product_allergen pa where pa.plu = l.plu) as contains
         from order_line l
         join guest_order o on o.id = l.order_id
         join product p on p.id = l.product_id
         join staff s on s.id = l.added_by
        where l.sent_at is not null and l.done_at is null and p.station = $1
          and l.sent_at > now() - interval '12 hours'
          and (l.status = 'active' or l.voided_at > now() - interval '20 minutes')
        order by l.sent_at, l.order_id, l.added_at`, [req.device!.station]);

    const tickets = new Map<string, {
      orderId: string; table: string; server: string; sentAt: string; allergies: string[];
      courses: { course: string; calledAt: string | null; items: { id: string; qty: number; name: string; note: string | null; voided: boolean; mods: string[]; allergens: string[]; seat: number | null }[] }[];
    }>();
    const cookNow = new Map<string, number>();
    const comingUp = new Map<string, number>();
    for (const r of rows) {
      const t = tickets.get(r.order_id) ?? {
        orderId: r.order_id, server: r.server, sentAt: r.sent_at, allergies: r.allergies ?? [],
        table: r.order_type === 'room' ? `Room ${r.table_label}` : r.table_label ? (/^\d+$/.test(r.table_label) ? `Table ${r.table_label}` : r.table_label) : r.order_type === 'bar' ? 'Bar' : 'Takeaway', courses: [],
      };
      tickets.set(r.order_id, t);
      let course = t.courses.find((x) => x.course === r.course);
      if (!course) { course = { course: r.course, calledAt: r.away_at, items: [] }; t.courses.push(course); }
      if (r.away_at && (!course.calledAt || r.away_at < course.calledAt)) course.calledAt = r.away_at;
      const tagged = new Set((r.allergies ?? []).map((a) => a.toLowerCase()));
      course.items.push({ id: r.line_id, qty: r.qty, name: r.name, note: r.note, voided: r.status !== 'active', seat: r.seat,
        mods: (r.modifiers ?? []).map((m) => m.name), allergens: [...new Set((r.contains ?? []).filter((a) => tagged.has(a.toLowerCase())))] });
      if (r.status === 'active') {
        const totals = r.away_at ? cookNow : comingUp;
        totals.set(r.name, (totals.get(r.name) ?? 0) + r.qty);
      }
    }
    const rank = ['drinks', 'none', 'small', 'large', 'dessert'];
    const list = [...tickets.values()]
      .map((t) => ({ ...t, courses: t.courses.sort((a, b) => rank.indexOf(a.course) - rank.indexOf(b.course)) }))
      // Only show bills with something to act on now; held-only bills appear in "coming up".
      .filter((t) => t.courses.some((c) => c.calledAt && c.items.some((i) => !i.voided)));
    const sortTotals = (m: Map<string, number>) => [...m.entries()].map(([name, qty]) => ({ name, qty }))
      .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
    return {
      station: req.device!.station, now: new Date().toISOString(),
      tickets: list, cookNow: sortTotals(cookNow), comingUp: sortTotals(comingUp),
    };
  }));

  app.post('/v1/kitchen/bump', async (req) => {
    const body = Bump.parse(req.body);
    return withTx(pool, ctx(req), async (c) => {
      const upd = await c.query(
        `update order_line l set done_at = now()
           from product p
          where l.product_id = p.id and p.station = $3 and l.order_id = $1 and l.course = $2
            and l.away_at is not null and l.done_at is null and l.status = 'active'
          returning l.id`, [body.orderId, body.course, req.device!.station]);
      if (upd.rowCount === 0) throw new HttpError(409, 'nothing_to_bump', 'Nothing on that ticket to clear');
      return { done: upd.rowCount };
    });
  });
}
