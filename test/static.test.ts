// The till page is always re-checked, so a new version reaches tills on the next load;
// the hashed files it loads are kept for good.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { getApp, owner, pool } from './helpers.js';

const dist = join(import.meta.dirname, '..', 'till', 'dist');
afterAll(async () => { await (await getApp()).close(); await pool.end(); await owner.end(); });

describe.runIf(existsSync(join(dist, 'index.html')))('serving the till', () => {
  it('never keeps an old page, keeps hashed files', async () => {
    const a = await getApp();
    for (const url of ['/', '/admin', '/admin/layouts']) {
      const r = await a.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(200);
      expect(String(r.headers['cache-control'])).toMatch(/no-cache|no-store/);
    }
    const asset = readdirSync(join(dist, 'assets')).find((f) => f.endsWith('.js'))!;
    const r = await a.inject({ method: 'GET', url: `/assets/${asset}` });
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });
});
