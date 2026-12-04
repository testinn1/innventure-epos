import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';

// The owner's database address is only for the pre-deploy step. Drop it before anything else
// runs, so it can never reach logs, error reports or anything the API does.
delete process.env.DATABASE_OWNER_URL;

const cfg = loadConfig();
let log: { error: (o: object, msg: string) => void; warn: (o: object, msg: string) => void } = {
  error: (o, msg) => console.error(msg, o), warn: (o, msg) => console.warn(msg, o),
};
const pool = createPool(cfg.DATABASE_URL, (err) => log.warn({ err: err.message }, 'database connection dropped; it will be replaced'));
const app = await buildApp(cfg, pool);
log = app.log;

// One request going wrong must never take the tills down with it: log it and carry on.
process.on('unhandledRejection', (reason) => {
  log.error({ err: reason instanceof Error ? { message: reason.message, stack: reason.stack } : String(reason) }, 'unhandled rejection');
});
// After an error nobody caught, the process may be in a bad state: stop cleanly and let Railway start a fresh copy.
process.on('uncaughtException', (err) => {
  log.error({ err: { message: err.message, stack: err.stack } }, 'uncaught exception; restarting');
  void shutdown(1);
});

let stopping = false;
async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  // Never hang on the way out: Railway waits 25 seconds, then stops the process anyway.
  const hard = setTimeout(() => process.exit(code), 20_000);
  hard.unref();
  try { await app.close(); await pool.end(); } catch { /* going down anyway */ }
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void shutdown(0); });

await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
