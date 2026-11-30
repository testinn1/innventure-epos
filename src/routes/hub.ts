import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Auth } from '../auth.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 30;
const LONG_POLL_MS = 20000;

const Result = z.object({ ok: z.boolean(), error: z.string().max(200).optional() }).strict();

// The site hub: collects its own site's print jobs and reports back. Nothing else.
export async function hubRoutes(app: FastifyInstance, opts: { pool: pg.Pool; auth: Auth }) {
  const { pool, auth } = opts;
  app.addHook('preHandler', auth.hubHook);
  const ctx = (req: FastifyRequest) => ({ siteId: req.device!.siteId, deviceId: req.device!.id });

  async function claim(req: FastifyRequest) {
    return withTx(pool, ctx(req), async (c) => {
      await c.query(`update device set last_seen_at = now() where id = app_device()`);
      // Give up on jobs that keep failing, so they show as failed on the tills.
      await c.query(`update print_job set status = 'failed', claimed_until = null
                      where status = 'claimed' and claimed_until < now() and attempts >= $1`, [MAX_ATTEMPTS]);
      const { rows } = await c.query<{ id: string; body: Buffer; host: string; port: number; printer: string }>(
        `with next as (
           select id from print_job
            where status = 'queued' or (status = 'claimed' and claimed_until < now())
            order by id limit 10 for update skip locked)
         update print_job j set status = 'claimed', attempts = attempts + 1,
                claimed_until = now() + make_interval(secs => $1)
           from next, printer p
          where j.id = next.id and p.id = j.printer_id
         returning j.id, j.body, host(p.host) as host, p.port, p.name as printer`, [LEASE_SECONDS]);
      return rows.map((r) => ({ id: r.id, host: r.host, port: r.port, printer: r.printer, body: r.body.toString('base64') }));
    });
  }

  // The hub waits here for up to `wait` seconds (default 20) so tickets print within a second.
  app.get('/v1/hub/jobs', async (req) => {
    const { wait } = z.object({ wait: z.coerce.number().int().min(0).max(LONG_POLL_MS / 1000).optional() }).parse(req.query);
    const until = Date.now() + (wait ?? LONG_POLL_MS / 1000) * 1000;
    for (;;) {
      const jobs = await claim(req);
      if (jobs.length || Date.now() > until) return { jobs };
      await new Promise((r) => setTimeout(r, 700));
    }
  });

  app.post('/v1/hub/jobs/:id/result', async (req) => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const body = Result.parse(req.body);
    return withTx(pool, ctx(req), async (c) => {
      const upd = await c.query(
        body.ok
          ? `update print_job set status = 'done', done_at = now(), claimed_until = null, error = null
              where id = $1 and status = 'claimed' returning id`
          // Retry later, waiting a little longer each time (5s, 10s, 15s ... about 3 minutes in all),
          // so a printer being restarted or refilled catches up without losing tickets.
          : `update print_job set status = case when attempts >= ${MAX_ATTEMPTS} then 'failed' else 'claimed' end,
                    claimed_until = case when attempts >= ${MAX_ATTEMPTS} then null
                                         else now() + make_interval(secs => attempts * 5) end,
                    error = $2
              where id = $1 and status = 'claimed' returning id`,
        body.ok ? [id] : [id, body.error ?? 'Printer did not respond']);
      if (!upd.rows[0]) throw new HttpError(409, 'not_claimed', 'That job is not waiting for a result');
      return { ok: true };
    });
  });
}
