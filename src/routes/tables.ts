import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

const Uuid = z.uuid();
const Move = z.object({ tableLabel: z.string().trim().min(1).max(20) }).strict();
const Covers = z.object({ covers: z.number().int().min(1).max(99) }).strict();

/** The table plan for tills, and moving bills between tables. */
export function tableRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
}) {
  const { pool, ctxOf, loadOrder } = opts;

  // Areas and tables with each table's open bill: what is owed, when it opened, how many guests,
  // whether food is waiting to be sent or a course is held.
  app.get('/v1/tables', async (req) => withTx(pool, ctxOf(req), async (c) => {
    const areas = (await c.query(`select id, name from floor_area where active order by sort, name`)).rows;
    const tables = (await c.query(
      `select t.id, t.area_id, t.label, t.seats, t.shape, t.x, t.y, t.w, t.h,
              o.id as order_id, o.covers, o.opened_at,
              case when o.id is null then null else order_due(o.id) - order_paid(o.id) end as left_pence,
              case when o.id is null then null else order_due(o.id) end as due_pence,
              (select count(*) from order_line l where l.order_id = o.id and l.status = 'active' and l.sent_at is null)::int as unsent,
              (select count(*) from order_line l where l.order_id = o.id and l.status = 'active' and l.sent_at is not null
                  and l.away_at is null and l.course in ('large', 'dessert'))::int as held,
              (select max(coalesce(l.away_at, l.sent_at)) from order_line l where l.order_id = o.id) as last_activity
         from dining_table t
         left join guest_order o on o.site_id = t.site_id and o.status = 'open' and o.order_type = 'table' and lower(o.table_label) = lower(t.label)
        where t.active order by t.area_id, t.label`)).rows;
    // Open table bills whose table is not on the plan (typed in by hand) still show.
    const loose = (await c.query(
      `select o.id as order_id, o.table_label as label, o.covers, o.opened_at, order_due(o.id) - order_paid(o.id) as left_pence
         from guest_order o
        where o.status = 'open' and o.order_type = 'table'
          and not exists (select 1 from dining_table t where t.active and t.site_id = o.site_id and lower(t.label) = lower(o.table_label))
        order by o.opened_at`)).rows;
    return { areas, tables, loose };
  }));

  app.post('/v1/orders/:id/move', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const b = Move.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const busy = await c.query(`select 1 from guest_order where status = 'open' and order_type = 'table' and lower(table_label) = lower($1) and id <> $2`, [b.tableLabel, id]);
      if (busy.rowCount) throw new HttpError(409, 'table_open', `Table ${b.tableLabel} already has an open bill`);
      const r = await c.query(`update guest_order set table_label = $2 where id = $1 and order_type = 'table' and status = 'open'`, [id, b.tableLabel]);
      if (!r.rowCount) throw new HttpError(409, 'not_allowed', 'Only open table bills can move');
      return loadOrder(c, id);
    });
  });

  app.post('/v1/orders/:id/covers', async (req) => {
    const id = Uuid.parse((req.params as { id: string }).id);
    const b = Covers.parse(req.body);
    return withTx(pool, ctxOf(req), async (c) => {
      const r = await c.query(`update guest_order set covers = $2 where id = $1 and status = 'open'`, [id, b.covers]);
      if (!r.rowCount) throw new HttpError(409, 'not_allowed', 'Only open bills can change');
      return loadOrder(c, id);
    });
  });
}
