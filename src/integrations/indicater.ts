import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';

/**
 * IndiCater (https://innventure.indicater.com/api, OpenAPI v3.0).
 *
 * Sales: POST /v3.0/Finance/CashSale or /CashlessSale creates a sale header for an outlet;
 * POST /v3.0/Finance/{kind}/{id}/Breakdown adds its lines. Each line carries the PLU as
 * DishReference, the bill id as TransactionReference and the bill line id as
 * LineItemReference, which lets a retry see what already arrived.
 *
 * Corrections: if a bill changes after it was sent (reopened, or refunded), its lines are
 * deleted (DELETE /v3.0/Finance/{kind}/{id}/Breakdown/{breakdownId}) and sent again.
 *
 * Allergens: GET /v3.0/RecipeManager/Dish?include=Allergens, matched by Info.DishReference
 * (where Innventure keeps the PLU).
 */
export interface IndiCaterSettings { baseUrl: string; username: string; password: string; companyId: number; timeoutMs?: number }

export interface Outlet { id: number; name: string; reference: string | null }
export interface DishAllergens {
  dishId: number; name: string; plu: number;
  contains: string[]; mayContain: string[]; missing: string[]; doesNotContain: string[]; vegetarian: boolean | null; vegan: boolean | null;
}
export type SaleKind = 'CashSale' | 'CashlessSale';
export interface Breakdown {
  DishName: string; DishReference: string; TransactionReference: string; LineItemReference: string;
  Quantity: number; TotalNet: number; TotalVat: number;
}

export interface IndiCater {
  outlets(): Promise<Outlet[]>;
  dishes(updatedFrom: Date): Promise<DishAllergens[]>;
  createSale(kind: SaleKind, outletId: number, when: Date): Promise<number>;
  lineRefs(kind: SaleKind, saleId: number): Promise<Set<string>>;
  addLines(kind: SaleKind, saleId: number, lines: Breakdown[]): Promise<void>;
  lineIds(kind: SaleKind, saleId: number): Promise<number[]>;
  deleteLine(kind: SaleKind, saleId: number, breakdownId: number): Promise<void>;
}

export class IndiCaterError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 60)) : []);
const list = (j: unknown): unknown[] => {
  if (Array.isArray(j)) return j;
  for (const k of ['Items', 'items', 'Data', 'data', 'Results', 'results']) {
    const v = (j as Record<string, unknown> | null)?.[k];
    if (Array.isArray(v)) return v;
  }
  return [];
};

export function makeIndiCater(s: IndiCaterSettings): IndiCater {
  const base = s.baseUrl.replace(/\/+$/, '');
  const timeout = s.timeoutMs ?? 20_000;
  let token: string | null = null;

  async function login() {
    const form = new FormData();
    form.set('Username', s.username);
    form.set('Password', s.password);
    let res: Response;
    try {
      res = await fetch(`${base}/login`, { method: 'POST', body: form, signal: AbortSignal.timeout(timeout), redirect: 'error' });
    } catch { throw new IndiCaterError('Could not reach IndiCater'); }
    if (res.status === 401 || res.status === 400) throw new IndiCaterError('IndiCater refused the username or password', res.status);
    if (!res.ok) throw new IndiCaterError(`IndiCater sign-in failed (${res.status})`, res.status);
    const text = await res.text();
    // The token's field name is not documented: take a JWT-looking value wherever it is.
    let found: string | null = null;
    try {
      const j = JSON.parse(text) as unknown;
      if (typeof j === 'string') found = j;
      else if (j && typeof j === 'object') {
        for (const v of Object.values(j as Record<string, unknown>)) if (typeof v === 'string' && v.split('.').length === 3) { found = v; break; }
      }
    } catch { found = text.trim().replace(/^"|"$/g, ''); }
    if (!found || found.length < 20) throw new IndiCaterError('IndiCater sign-in gave no token');
    token = found;
  }

  async function call(method: string, path: string, body?: unknown, retry = true): Promise<unknown> {
    if (!token) await login();
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`, 'x-company-id': String(s.companyId), accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
    } catch { throw new IndiCaterError('Could not reach IndiCater'); }
    if (res.status === 401 && retry) { token = null; return call(method, path, body, false); }
    const text = await res.text();
    if (!res.ok) throw new IndiCaterError(`IndiCater ${method} ${path.split('?')[0]} failed (${res.status})${text ? `: ${text.slice(0, 160)}` : ''}`, res.status);
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new IndiCaterError('IndiCater sent back something unexpected'); }
  }

  return {
    async outlets() {
      return list(await call('GET', '/v3.0/Company/Outlet')).flatMap((o) => {
        const r = o as { Id?: unknown; Name?: unknown; Reference?: unknown };
        return typeof r.Id === 'number' ? [{ id: r.Id, name: String(r.Name ?? r.Id).slice(0, 80), reference: typeof r.Reference === 'string' ? r.Reference : null }] : [];
      });
    },
    async dishes(updatedFrom) {
      const q = new URLSearchParams({ include: 'Allergens', updatedFrom: updatedFrom.toISOString() });
      return list(await call('GET', `/v3.0/RecipeManager/Dish?${q}`)).flatMap((d) => {
        const r = d as { Id?: unknown; Name?: unknown; Info?: { Id?: unknown; Name?: unknown; DishReference?: unknown }; Allergens?: Record<string, unknown> };
        const ref = String(r.Info?.DishReference ?? '').trim();
        const id = Number(r.Id ?? r.Info?.Id);
        if (!/^\d{1,9}$/.test(ref) || !Number.isInteger(id) || !r.Allergens) return [];
        const a = r.Allergens;
        return [{
          dishId: id, plu: Number(ref), name: String(r.Info?.Name ?? r.Name ?? '').slice(0, 120),
          contains: strings(a.Contains), mayContain: strings(a.MayContain), missing: strings(a.MissingAllergens), doesNotContain: strings(a.DoesNotContain),
          vegetarian: typeof a.SuitableForVegetarians === 'boolean' ? a.SuitableForVegetarians : null,
          vegan: typeof a.SuitableForVegans === 'boolean' ? a.SuitableForVegans : null,
        }];
      });
    },
    async createSale(kind, outletId, when) {
      const j = await call('POST', `/v3.0/Finance/${kind}`, { OutletId: outletId, TransactionDate: when.toISOString(), EPOS: true }) as Record<string, { Id?: unknown }> | null;
      const id = j?.[kind === 'CashSale' ? 'CashSalesInfo' : 'CashlessSalesInfo']?.Id;
      if (typeof id !== 'number') throw new IndiCaterError('IndiCater did not return the new sale id');
      return id;
    },
    async lineRefs(kind, saleId) {
      const refs = new Set<string>();
      for (const b of list(await call('GET', `/v3.0/Finance/${kind}/${saleId}/Breakdown`))) {
        const r = (b as { EposMetaData?: { LineItemReference?: unknown } }).EposMetaData?.LineItemReference;
        if (typeof r === 'string') refs.add(r);
      }
      return refs;
    },
    async addLines(kind, saleId, lines) {
      if (lines.length) await call('POST', `/v3.0/Finance/${kind}/${saleId}/Breakdown`, lines);
    },
    async lineIds(kind, saleId) {
      return list(await call('GET', `/v3.0/Finance/${kind}/${saleId}/Breakdown`)).flatMap((b) => {
        const id = (b as { Id?: unknown }).Id;
        return typeof id === 'number' ? [id] : [];
      });
    },
    async deleteLine(kind, saleId, breakdownId) {
      try { await call('DELETE', `/v3.0/Finance/${kind}/${saleId}/Breakdown/${breakdownId}`); }
      catch (e) { if (!(e instanceof IndiCaterError && e.status === 404)) throw e; } // already gone
    },
  };
}

// ---------------------------------------------------------------- sending sales

type Payload = {
  order: string; site: number; outlet: number | null; closed_at: string; cash_pence: number; card_pence: number;
  lines: { id: string; plu: number; name: string; qty: number; vat_rate_bp: number; gross_pence: number }[];
};
type Box = {
  order_id: string; attempts: number; resync: boolean; version: number; cash_sale_id: number | null; cash_lines_done: boolean;
  card_sale_id: number | null; card_lines_done: boolean;
};

/** Splits each line's money between the cash and card parts, to the penny. */
export function splitSale(p: Payload) {
  const total = p.cash_pence + p.card_pence;
  const cashShare = total > 0 ? p.cash_pence / total : 1;
  const itemsTo: 'cash' | 'card' = p.cash_pence >= p.card_pence ? 'cash' : 'card';
  const part = (which: 'cash' | 'card'): Breakdown[] => p.lines.flatMap((l) => {
    const cashGross = Math.round(l.gross_pence * cashShare);
    const gross = which === 'cash' ? cashGross : l.gross_pence - cashGross;
    const qty = which === itemsTo ? l.qty : 0;
    if (gross === 0 && qty === 0) return [];
    const vat = Math.round((gross * l.vat_rate_bp) / (10000 + l.vat_rate_bp));
    return [{
      DishName: l.name, DishReference: String(l.plu), TransactionReference: p.order, LineItemReference: l.id,
      Quantity: qty, TotalNet: (gross - vat) / 100, TotalVat: vat / 100,
    }];
  });
  return { cash: part('cash'), card: part('card') };
}

const BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240, 360];

export async function sendQueuedSales(pool: pg.Pool, ic: IndiCater, log?: FastifyBaseLogger, limit = 25) {
  const due = (await pool.query<Box>(
    `select order_id, attempts, resync, version, cash_sale_id, cash_lines_done, card_sale_id, card_lines_done
       from indicater_outbox where status = 'pending' and next_at <= now() order by next_at limit $1`, [limit])).rows;
  let sent = 0;
  for (const b of due) {
    try {
      const p = (await pool.query<{ s: Payload }>(`select indicater_sale($1) as s`, [b.order_id])).rows[0]!.s;
      if (!p.lines.length && !b.resync) {
        await pool.query(`update indicater_outbox set status = 'skipped', last_error = 'No items on the bill' where order_id = $1 and version = $2`, [b.order_id, b.version]);
        continue;
      }
      if (!p.outlet) {
        // Not an error yet: waiting for a manager to link the site. Check again later.
        await pool.query(`update indicater_outbox set next_at = now() + interval '15 minutes', last_error = 'Site not linked to an IndiCater outlet' where order_id = $1`, [b.order_id]);
        continue;
      }
      const parts = splitSale(p);
      for (const [kind, lines, idCol, doneCol] of [
        ['CashSale', parts.cash, 'cash_sale_id', 'cash_lines_done'],
        ['CashlessSale', parts.card, 'card_sale_id', 'card_lines_done'],
      ] as const) {
        if (b.resync) {
          // The bill changed after it was sent: replace its lines in IndiCater.
          const saleId = b[idCol];
          if (saleId) {
            for (const id of await ic.lineIds(kind, saleId)) await ic.deleteLine(kind, saleId, id);
            await ic.addLines(kind, saleId, lines);
            continue;
          }
        }
        if (!lines.length || b[doneCol]) continue;
        let saleId = b[idCol];
        if (!saleId) {
          saleId = await ic.createSale(kind, p.outlet, new Date(p.closed_at));
          // Remember the header straight away, so a retry adds lines to it rather than making another.
          await pool.query(`update indicater_outbox set ${idCol} = $2 where order_id = $1`, [b.order_id, saleId]);
          b[idCol] = saleId;
        }
        const already = b.attempts > 0 ? await ic.lineRefs(kind, saleId) : new Set<string>();
        await ic.addLines(kind, saleId, lines.filter((l) => !already.has(l.LineItemReference)));
        await pool.query(`update indicater_outbox set ${doneCol} = true where order_id = $1 and version = $2`, [b.order_id, b.version]);
        b[doneCol] = true;
      }
      // Only if the bill has not changed again meanwhile; otherwise the next round sends it again.
      await pool.query(`update indicater_outbox set status = 'sent', resync = false, sent_at = now(), last_error = null where order_id = $1 and version = $2`, [b.order_id, b.version]);
      sent++;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      const n = b.attempts + 1;
      await pool.query(
        `update indicater_outbox set attempts = $2, last_error = $3,
                status = case when $2 >= 20 then 'failed' else 'pending' end,
                next_at = now() + make_interval(mins => $4) where order_id = $1 and version = $5`,
        [b.order_id, n, msg, BACKOFF_MIN[Math.min(n - 1, BACKOFF_MIN.length - 1)], b.version]);
      log?.warn({ order: b.order_id, err: msg }, 'IndiCater sale not sent');
      if (err instanceof IndiCaterError && (err.status === undefined || err.status === 401)) break; // down or bad login: stop this round
    }
  }
  return sent;
}

// ---------------------------------------------------------------- allergens

export async function syncAllergens(pool: pg.Pool, ic: IndiCater, full = false) {
  const st = (await pool.query<{ value: { last?: string } }>(`select value from integration_state where name = 'indicater.allergens'`)).rows[0];
  const from = !full && st?.value.last ? new Date(new Date(st.value.last).getTime() - 60_000) : new Date('2000-01-01T00:00:00Z');
  const started = new Date();
  const dishes = await ic.dishes(from);
  for (const d of dishes) {
    await pool.query(
      `insert into product_allergen (plu, dish_id, dish_name, contains, may_contain, missing, does_not_contain, vegetarian, vegan, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       on conflict (plu) do update set dish_id = excluded.dish_id, dish_name = excluded.dish_name, contains = excluded.contains,
         may_contain = excluded.may_contain, missing = excluded.missing, does_not_contain = excluded.does_not_contain,
         vegetarian = excluded.vegetarian, vegan = excluded.vegan, updated_at = now()`,
      [d.plu, d.dishId, d.name, d.contains, d.mayContain, d.missing, d.doesNotContain, d.vegetarian, d.vegan]);
  }
  await pool.query(
    `insert into integration_state (name, value, updated_at) values ('indicater.allergens', $1, now())
     on conflict (name) do update set value = excluded.value, updated_at = now()`,
    [{ last: started.toISOString(), dishes: dishes.length }]);
  return dishes.length;
}
