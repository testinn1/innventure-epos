import pg from 'pg';

export interface ActorContext {
  siteId: number;
  staffId?: number;
  deviceId?: string;
}

export function createPool(url: string, onError?: (err: Error) => void): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: 20,
    // If the database is busy or away, fail the request in a few seconds rather than hang the till.
    connectionTimeoutMillis: 8000,
    statement_timeout: 5000,
    idle_in_transaction_session_timeout: 10000,
    application_name: 'epos-api',
  });
  // A connection that drops while idle (database restart, network blip) raises an error on the
  // pool. With nobody listening that would stop the whole server; the pool replaces the connection.
  pool.on('error', (err) => { onError?.(err); });
  return pool;
}

/**
 * Runs a background job on a timer: one run at a time in this process, and one at a time
 * across every copy of the server (a database advisory lock), so two copies running during a
 * deploy can never send the same sale or payment check twice. Errors are logged, never thrown.
 */
export function everyLocked(pool: pg.Pool, name: string, ms: number, fn: () => Promise<unknown>,
  warn: (o: object, msg: string) => void): { stop: () => void; run: () => Promise<boolean> } {
  let busy = false;
  const run = async () => {
    if (busy) return false;
    busy = true;
    let c: pg.PoolClient | undefined;
    let broken = false;
    try {
      c = await pool.connect();
      const got = (await c.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext('epos-worker'), hashtext($1)) as ok`, [name])).rows[0]!.ok;
      if (!got) return false;
      try { await fn(); } finally {
        await c.query(`select pg_advisory_unlock(hashtext('epos-worker'), hashtext($1))`, [name]).catch(() => { c?.release(true); c = undefined; });
      }
      return true;
    } catch (err) {
      broken = true; // the lock goes with the connection, so close it rather than hand it back
      warn({ err: err instanceof Error ? err.message : String(err) }, `${name} failed`);
      return false;
    } finally {
      c?.release(broken);
      busy = false;
    }
  };
  const timer = setInterval(() => { void run(); }, ms);
  timer.unref();
  return { stop: () => clearInterval(timer), run };
}

/**
 * Runs fn in one transaction with the acting site, staff member and device set for that
 * transaction only. Row-level security and the journal triggers read these settings.
 */
export async function withTx<T>(pool: pg.Pool, ctx: ActorContext | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (ctx) {
      await client.query(
        `select set_config('app.site_id', $1, true), set_config('app.staff_id', $2, true),
                set_config('app.device_id', $3, true)`,
        [String(ctx.siteId), ctx.staffId != null ? String(ctx.staffId) : '', ctx.deviceId ?? ''],
      );
    }
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
