// Whether this server can reach the cloud right now. In the cloud it always can. A site
// server counts the line as up while its regular calls to the cloud succeed (the upload runs
// every 5 seconds), and as down after 20 seconds without one succeeding.
import { HttpError } from '../lib/errors.js';

export interface Link {
  readonly site: boolean;
  online(): boolean;
  /** When the line was last seen working (site servers only). */
  lastOk(): Date | null;
  /** When the line went down, if it is down now. */
  downSince(): Date | null;
  ok(): void;
  failed(): void;
}

const GRACE_MS = 20_000;

export function makeLink(site: boolean, now: () => number = Date.now): Link {
  let last: number | null = null;
  let firstFail: number | null = null;
  const started = now();
  return {
    site,
    online: () => !site || (last !== null && now() - last < GRACE_MS),
    lastOk: () => (last === null ? null : new Date(last)),
    downSince() {
      if (!site) return null;
      if (last !== null && now() - last < GRACE_MS) return null;
      return new Date(firstFail ?? last ?? started);
    },
    ok() { last = now(); firstFail = null; },
    failed() { if (firstFail === null) firstFail = now(); },
  };
}

/** Things that need the internet. While the line is down they are switched off, not guessed. */
export const NEEDS_INTERNET: { method: string; path: RegExp; what: string; when?: (body: unknown) => boolean }[] = [
  { method: 'POST', path: /^\/v1\/orders\/[^/]+\/card$/, what: 'The card machine link' },
  { method: 'POST', path: /^\/v1\/orders\/[^/]+\/hold(\/take)?$/, what: 'Card holds' },
  { method: 'POST', path: /^\/v1\/orders\/[^/]+\/charge-to-room$/, what: 'Charge to room' },
  // Checking in without a card hold still works.
  { method: 'POST', path: /^\/v1\/rooms\/check-in$/, what: 'A card hold at check-in', when: (b) => Number((b as { holdPence?: unknown })?.holdPence ?? 0) > 0 },
  { method: 'POST', path: /^\/v1\/leat\//, what: 'Loyalty and gift cards' },
  { method: 'POST', path: /^\/v1\/orders\/[^/]+\/leat\//, what: 'Loyalty and gift cards' },
  { method: 'POST', path: /^\/v1\/orders\/[^/]+\/email$/, what: 'Email receipts' },
];

export function offlineRefusal(method: string, url: string, body: unknown, link: Link): HttpError | null {
  if (link.online()) return null;
  const path = url.split('?')[0]!;
  const hit = NEEDS_INTERNET.find((n) => n.method === method && n.path.test(path) && (!n.when || n.when(body)));
  if (!hit) return null;
  return new HttpError(503, 'offline', `${hit.what} needs the internet, which is down at the moment. It comes back on by itself when the line returns.`);
}

/** No answer from the cloud, or the cloud itself failing. */
export function cloudUnreachable(e: unknown): boolean {
  const err = e as { name?: string; message?: string; status?: number } | null;
  if (!err) return true;
  if (err.name === 'TypeError' || err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (typeof err.status === 'number') return err.status >= 500;
  return /answered 5\d\d|\(5\d\d\)/.test(err.message ?? '');
}
