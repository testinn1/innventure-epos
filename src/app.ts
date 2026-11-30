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
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { hubRoutes } from './routes/hub.js';
import { kitchenRoutes } from './routes/kitchen.js';
import { orderRoutes } from './routes/orders.js';

declare module 'fastify' { interface FastifyInstance { cardSweep: (idle?: number) => Promise<number> } }

export async function buildApp(cfg: Config, pool: pg.Pool, deps: { dojo?: Dojo | null } = {}) {
  const app = Fastify({
    bodyLimit: 32 * 1024,
    trustProxy: cfg.NODE_ENV === 'production', // Railway's proxy sets X-Forwarded-For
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
        imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], manifestSrc: ["'self'"],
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
    await app.register(fastifyStatic, { root: tillDir, index: ['index.html'], dotfiles: 'deny', maxAge: '1h', immutable: false });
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
  // Lets the server (and tests) run the card check on demand.
  const hooks: { cardSweep?: (idle?: number) => Promise<number> } = {};
  app.decorate('cardSweep', (idle?: number) => hooks.cardSweep?.(idle) ?? Promise.resolve(0));
  await app.register(orderRoutes, { pool, auth, dojo, cardTestMode: dojoTestMode(cfg), cardCheckSeconds: cfg.CARD_CHECK_SECONDS, hooks });
  await app.register(kitchenRoutes, { pool, auth });
  await app.register(hubRoutes, { pool, auth });
  await app.register(adminRoutes, { cfg, pool, dojo });
  return app;
}
