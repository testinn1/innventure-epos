export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

// Postgres error codes our own triggers raise, with messages written for staff to read.
const PG_TO_HTTP: Record<string, [number, string]> = {
  '23514': [409, 'not_allowed'],   // check_violation
  '42501': [403, 'forbidden'],     // insufficient_privilege (includes row-level security)
  '23503': [404, 'not_found'],     // foreign_key_violation
  '23505': [409, 'duplicate'],     // unique_violation
  '22P02': [400, 'bad_request'],   // invalid_text_representation (e.g. bad uuid)
};

/** Turns any error into a safe response. Unknown errors never leak their detail. */
export function toHttp(err: unknown): { status: number; body: { error: string; message: string } } {
  if (err instanceof HttpError) return { status: err.status, body: { error: err.code, message: err.message } };
  const e = err as { code?: string; message?: string; statusCode?: number; validation?: unknown };
  if (e && typeof e.code === 'string' && PG_TO_HTTP[e.code]) {
    const [status, code] = PG_TO_HTTP[e.code]!;
    // Row-level security and grant failures carry Postgres wording; replace it.
    const ours = e.code === '23514' || (e.code === '42501' && !/row-level security|permission denied/.test(e.message ?? ''));
    return { status, body: { error: code, message: ours ? e.message! : 'Not allowed' } };
  }
  if (e && e.statusCode === 429) return { status: 429, body: { error: 'rate_limited', message: 'Too many requests, slow down' } };
  if (e && e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
    return { status: e.statusCode, body: { error: 'bad_request', message: 'Bad request' } };
  }
  return { status: 500, body: { error: 'server_error', message: 'Something went wrong' } };
}
