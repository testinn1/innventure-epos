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
import { toHttp } from './lib/errors.js';
import { dojoFromConfig, dojoTestMode } from './payments.js';
import type { Dojo } from './payments/dojo.js';
import { makeIndiCater, sendQueuedSales, syncAllergens, type IndiCater } from './integrations/indicater.js';
import { authRoutes } from './routes/auth.js';
import { clockRoutes } from './routes/clock.js';
import { makeWorkforce, sendClockEvents, sendDemand, type Workforce } from './integrations/workforce.js';
import { adminRoutes } from './routes/admin.js';
import { hubRoutes } from './routes/hub.js';
import { kitchenRoutes } from './routes/kitchen.js';
import { orderRoutes } from './routes/orders.js';
import { makeMailer, type Mailer } from './lib/mailer.js';
import { makeLeat, sendLeatJobs, type Leat } from './integrations/leat.js';

declare module 'fastify' { interface FastifyInstance { cardSweep: (idle?: number) => Promise<number> } }

export async function buildApp(cfg: Config, pool: pg.Pool, deps: { dojo?: Dojo | null; indicater?: IndiCater | null; workforce?: Workforce | null; mailer?: Mailer | null; leat?: Leat | null } = {}) {
  const app = Fastify({
    bodyLimit: 32 * 1024,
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
    // Count per device where there is one, otherwise per address.
    keyGenerator: (req) => (typeof req.headers['x-device-token'] === 'string'
      ? `d:${req.headers['x-device-token'].slice(0, 16)}` : `ip:${req.ip}`),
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

  const auth = makeAuth(cfg, pool);
  const dojo = deps.dojo !== undefined ? deps.dojo : dojoFromConfig(cfg);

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
  const hooks: { cardSweep?: (idle?: number) => Promise<number> } = {};
  app.decorate('cardSweep', (idle?: number) => hooks.cardSweep?.(idle) ?? Promise.resolve(0));
  const mailer = deps.mailer !== undefined ? deps.mailer
    : cfg.SMTP_URL && cfg.RECEIPT_FROM ? makeMailer(cfg.SMTP_URL, cfg.RECEIPT_FROM) : null;
  const leat = deps.leat !== undefined ? deps.leat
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
  await app.register(adminRoutes, { cfg, pool, dojo, indicater, workforce, leat });
  // Points, voucher redemptions and reversals go to Leat every 30 seconds. One run at a time.
  if (leat && cfg.INDICATER_SYNC_SECONDS > 0) {
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      sendLeatJobs(pool, leat, app.log).catch((e) => app.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'Leat sync')).finally(() => { busy = false; });
    }, 30_000);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }
  if (workforce && cfg.INDICATER_SYNC_SECONDS > 0) {
    let busy = false;
    let lastDemand = 0; // 15-minute demand figures go every 5 minutes
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      const demandDue = Date.now() - lastDemand > 300_000;
      sendClockEvents(pool, workforce, app.log)
        .then(async () => { if (demandDue) { lastDemand = Date.now(); await sendDemand(pool, workforce, app.log); } })
        .catch((e) => app.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'Workforce sync')).finally(() => { busy = false; });
    }, 30_000);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }

  // Sales go to IndiCater every minute; allergens are refreshed every hour. One run at a time.
  if (indicater && cfg.INDICATER_SYNC_SECONDS > 0) {
    let busy = false;
    let lastAllergens = 0;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await sendQueuedSales(pool, indicater, app.log);
        if (Date.now() - lastAllergens > 3_600_000) { lastAllergens = Date.now(); await syncAllergens(pool, indicater); }
      } catch (err) { app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'IndiCater sync'); }
      finally { busy = false; }
    };
    const timer = setInterval(() => { void tick(); }, cfg.INDICATER_SYNC_SECONDS * 1000);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }
  return app;
}
