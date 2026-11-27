import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';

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
