import pg from 'pg';

export interface ActorContext {
  siteId: number;
  staffId?: number;
  deviceId?: string;
}

export function createPool(url: string): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: 10,
    statement_timeout: 5000,
    idle_in_transaction_session_timeout: 10000,
    application_name: 'epos-api',
  });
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
