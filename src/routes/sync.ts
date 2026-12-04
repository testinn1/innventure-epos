// Cloud side of site servers. A site server signs in with its own device secret (it is
// enrolled like the print hub) and can only ever read its own site's data.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Auth } from '../auth.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import { siteKeyOf } from '../lib/secrets.js';
import { buildSnapshot } from '../sync/master.js';

export async function syncRoutes(app: FastifyInstance, opts: { cfg: Config; pool: pg.Pool; auth: Auth }) {
  const { cfg, pool, auth } = opts;
  app.addHook('preHandler', auth.hubHook);

  // Products, prices, staff, devices, layouts and settings for the caller's site.
  // Unchanged since last time: 304, nothing sent.
  app.get('/v1/sync/master', async (req, reply) => {
    const device = req.device!;
    const snap = await withTx(pool, { siteId: device.siteId, deviceId: device.id }, async (c) => {
      const code = (await c.query<{ code: string }>(`select code from site where id = $1`, [device.siteId])).rows[0]!.code;
      return buildSnapshot(c, device.siteId, {
        pin: siteKeyOf(cfg.PIN_PEPPER, code, 'pin'),
        device: siteKeyOf(cfg.DEVICE_TOKEN_PEPPER, code, 'device'),
      });
    });
    const etag = `"${snap.version}"`;
    reply.header('etag', etag).header('cache-control', 'no-store');
    if (req.headers['if-none-match'] === etag) return reply.status(304).send();
    return snap;
  });
}
