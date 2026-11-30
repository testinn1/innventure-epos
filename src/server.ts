import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';

// The owner's database address is only for the pre-deploy step. Drop it before anything else
// runs, so it can never reach logs, error reports or anything the API does.
delete process.env.DATABASE_OWNER_URL;

const cfg = loadConfig();
const pool = createPool(cfg.DATABASE_URL);
const app = await buildApp(cfg, pool);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
