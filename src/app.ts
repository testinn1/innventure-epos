import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import type pg from 'pg';
import { ZodError } from 'zod';
import { makeAuth } from './auth.js';
import type { Config } from './config.js';
import { everyLocked } from './db/pool.js';
import { toHttp } from './lib/errors.js';
import { dojoFromConfig, dojoTestMode } from './payments.js';
import type { Dojo } from './payments/dojo.js';
import { makeIndiCater, sendQueuedSales, syncAllergens, type IndiCater } from './integrations/indicater.js';
import { authRoutes } from './routes/auth.js';
import { clockRoutes } from './routes/clock.js';
import { makeWorkforce, sendClockEvents, sendDemand, type Workforce } from './integrations/workforce.js';
import { adminRoutes } from './routes/admin.js';
import { syncRoutes } from './routes/sync.js';
import { pullMaster, pushTrading } from './sync/site.js';
import { cloudUnreachable, makeLink, offlineRefusal, type Link } from './sync/link.js';
import { hubRoutes } from './routes/hub.js';
import { proxyRoutes, type ReceiptMessage } from './routes/proxy.js';
import { makeCloudDojo, makeCloudLeat, makeCloudMailer } from './sync/cloud-clients.js';
import { kitchenRoutes } from './routes/kitchen.js';
import { orderRoutes } from './routes/orders.js';
import { makeMailer, type Mailer } from './lib/mailer.js';
import { makeLeat, sendLeatJobs, type Leat } from './integrations/leat.js';

declare module 'fastify' { interface FastifyInstance { cardSweep: (idle?: number) => Promise<number> } }

export async function buildApp(cfg: Config, pool: pg.Pool, deps: { dojo?: Dojo | null; indicater?: IndiCater | null; workforce?: Workforce | null; mailer?: Mailer | null; leat?: Leat | null; link?: Link } = {}) {
  const link = deps.link ?? makeLink(cfg.EPOS_MODE === 'site');
  const app = Fastify({
    bodyLimit: 32 * 1024,
    // A caller that sends its request too slowly is cut off, so slow connections cannot pile up.
    requestTimeout: 60_000,
    connectionTimeout: 120_000,
    // Trust only Railway's own proxy (one hop). Trusting every hop would take the client's
    // address from a header the client can write itself, and let anyone dodge rate limits.
    trustProxy: cfg.NODE_ENV === 'production' ? (_addr: string, hop: number) => hop < 1 : false,
    logger: cfg.NODE_ENV === 'test' ? false : {
      level: 'info',
      // Never write secrets to the logs.
      redact: { paths: ['req.headers.authorization', 'req.headers["x-device-token"]', 'req.headers.cookie'], censor: '[hidden]' },
    },
  });

  // The till page may load only its own scripts, styles and fonts, and talk only to this server.
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], fontSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], manifestSrc: ["'self'"], workerSrc: ["'self'"],
        baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cors, { origin: cfg.allowedOrigins, credentials: false });
  await app.register(rateLimit, {
    max: 600 * cfg.RATE_LIMIT_SCALE,
    timeWindow: '1 minute',
    // Count per device where there is one, otherwise per address. Routes that need no device
    // (enrolling, back-office sign-in) count per address only: see ipOnly.
    keyGenerator: (req) => (typeof req.headers['x-device-token'] === 'string'
      ? `d:${req.headers['x-device-token'].slice(0, 16)}` : `ip:${req.ip}`),
  });
  // A ceiling per address on top, whatever device token is claimed: a made-up token gets its
  // own count above, so without this an attacker could dodge the limit by inventing tokens.
  // Sized for a whole site behind one address (tills, kitchen screens and the print hub).
  const perIp = new Map<string, number>();
  const ipTimer = setInterval(() => perIp.clear(), 60_000);
  ipTimer.unref();
  app.addHook('onClose', async () => clearInterval(ipTimer));
  const IP_MAX = 6000 * cfg.RATE_LIMIT_SCALE;
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    if (perIp.size > 50_000) perIp.clear();
    const n = (perIp.get(req.ip) ?? 0) + 1;
    perIp.set(req.ip, n);
    if (n > IP_MAX) return reply.status(429).send({ error: 'rate_limited', message: 'Too many requests, slow down' });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'bad_request', message: 'Some details are missing or not valid' });
    }
    const { status, body } = toHttp(err);
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.status(status).send(body);
  });
  const tillDir = join(import.meta.dirname, '..', 'till', 'dist');
  const serveTill = existsSync(join(tillDir, 'index.html'));
  if (serveTill) {
    // The page itself is always checked for a new version; the files it loads have their
    // content hash in the name, so they can be kept for good.
    await app.register(fastifyStatic, {
      root: tillDir, index: ['index.html'], dotfiles: 'deny', cacheControl: false,
      setHeaders: (res, path) => {
        res.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (serveTill && req.method === 'GET' && !req.url.startsWith('/v1/')) {
      return reply.header('cache-control', 'no-store').sendFile('index.html');
    }
    return reply.status(404).send({ error: 'not_found', message: 'Not found' });
  });

  // While a site server cannot reach the cloud, what needs the internet is refused with a
  // plain message rather than left to time out (see sync/link.ts).
  app.addHook('preHandler', async (req) => {
    const refusal = offlineRefusal(req.method, req.url, req.body, link);
    if (refusal) throw refusal;
  });
  // The till asks this every few seconds to show whether the internet is down.
  app.get('/v1/status', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return { mode: cfg.EPOS_MODE, online: link.online(), downSince: link.downSince()?.toISOString() ?? null };
  });

  const auth = makeAuth(cfg, pool);
  const site = cfg.EPOS_MODE === 'site';
  // A site server holds no Dojo, Leat or email keys: it asks the cloud (routes/proxy.ts).
  const dojo = deps.dojo !== undefined ? deps.dojo : site ? makeCloudDojo(cfg, link) : dojoFromConfig(cfg);

  // Railway checks this before switching traffic to a new deploy.
  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await pool.query('select 1');
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
  await app.register(authRoutes, { cfg, pool, auth });
  await app.register(clockRoutes, { cfg, pool, auth });
  // Lets the server (and tests) run the card check on demand.
  const hooks: { cardSweep?: (idle?: number) => Promise<number>; receiptMessage?: ReceiptMessage } = {};
  app.decorate('cardSweep', (idle?: number) => hooks.cardSweep?.(idle) ?? Promise.resolve(0));
  const mailer = deps.mailer !== undefined ? deps.mailer
    : site ? makeCloudMailer(cfg, link, () => pushTrading(cfg, app.log))
    : cfg.SMTP_URL && cfg.RECEIPT_FROM ? makeMailer(cfg.SMTP_URL, cfg.RECEIPT_FROM) : null;
  const leat = deps.leat !== undefined ? deps.leat
    : site ? makeCloudLeat(cfg, link)
    : cfg.LEAT_API_KEY ? makeLeat({ baseUrl: cfg.LEAT_URL, token: cfg.LEAT_API_KEY }) : null;
  await app.register(orderRoutes, { pool, auth, dojo, mailer, leat, cardTestMode: dojoTestMode(cfg), cardCheckSeconds: cfg.CARD_CHECK_SECONDS, hooks });
  await app.register(kitchenRoutes, { pool, auth });
  await app.register(hubRoutes, { pool, auth });
  const indicater = deps.indicater !== undefined ? deps.indicater
    : cfg.INDICATER_USERNAME && cfg.INDICATER_PASSWORD && cfg.INDICATER_COMPANY_ID
      ? makeIndiCater({ baseUrl: cfg.INDICATER_URL, username: cfg.INDICATER_USERNAME, password: cfg.INDICATER_PASSWORD, companyId: cfg.INDICATER_COMPANY_ID })
      : null;
  const workforce = deps.workforce !== undefined ? deps.workforce
    : cfg.WORKFORCE_TOKEN ? makeWorkforce({ baseUrl: cfg.WORKFORCE_URL, token: cfg.WORKFORCE_TOKEN }) : null;
  // The back office and the head-office jobs only run in the cloud; a site server copies from it.
  const cloud = cfg.EPOS_MODE === 'cloud';
  if (cloud) {
    await app.register(adminRoutes, { cfg, pool, dojo, indicater, workforce, leat });
    await app.register(syncRoutes, { cfg, pool, auth });
    await app.register(proxyRoutes, { pool, auth, dojo, leat, mailer, receiptMessage: (ctx, id) => hooks.receiptMessage!(ctx, id) });
  }
  // Background jobs. Each runs one at a time, across every copy of the server (see everyLocked).
  const warn = (o: object, msg: string) => app.log.warn(o, msg);
  const jobs: { stop: () => void }[] = [];
  if (!cloud && cfg.MASTER_SYNC_SECONDS > 0) {
    // Products, prices, staff and settings from the cloud.
    // The cloud refusing something (a 4xx) still means the line works; no answer, or the cloud
    // itself failing (5xx), means the internet is down as far as the tills are concerned.
    const seen = <T>(p: Promise<T>) => p.then((r) => { link.ok(); return r; }, (e) => {
      if (cloudUnreachable(e)) link.failed(); else link.ok();
      throw e;
    });
    jobs.push(everyLocked(pool, 'Master data', cfg.MASTER_SYNC_SECONDS * 1000, () => seen(pullMaster(cfg, app.log)), warn));
    // What the site trades goes up every 5 seconds; while the line is down it waits in the queue.
    // These calls are also how the site server knows whether the internet is up.
    jobs.push(everyLocked(pool, 'Upload', 5000, () => seen(pushTrading(cfg, app.log)), warn));
  }
  if (cloud && leat && cfg.INDICATER_SYNC_SECONDS > 0) {
    // Points, voucher redemptions and reversals go to Leat every 30 seconds.
    jobs.push(everyLocked(pool, 'Leat sync', 30_000, () => sendLeatJobs(pool, leat, app.log), warn));
  }
  if (cloud && workforce && cfg.INDICATER_SYNC_SECONDS > 0) {
    let lastDemand = 0; // 15-minute demand figures go every 5 minutes
    jobs.push(everyLocked(pool, 'Workforce sync', 30_000, async () => {
      const demandDue = Date.now() - lastDemand > 300_000;
      await sendClockEvents(pool, workforce, app.log);
      if (demandDue) { lastDemand = Date.now(); await sendDemand(pool, workforce, app.log); }
    }, warn));
  }
  if (cloud && indicater && cfg.INDICATER_SYNC_SECONDS > 0) {
    // Sales go to IndiCater every minute; allergens are refreshed every hour.
    let lastAllergens = 0;
    jobs.push(everyLocked(pool, 'IndiCater sync', cfg.INDICATER_SYNC_SECONDS * 1000, async () => {
      await sendQueuedSales(pool, indicater, app.log);
      if (Date.now() - lastAllergens > 3_600_000) { lastAllergens = Date.now(); await syncAllergens(pool, indicater); }
    }, warn));
  }
  app.addHook('onClose', async () => { for (const j of jobs) j.stop(); });
  return app;
}
