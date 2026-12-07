// Cloud side: Dojo, Leat and email calls made on behalf of a site server, so the keys for them
// never sit on a pub PC. Each call is checked against the caller's own site: its own card
// machines, Dojo payments and sessions the cloud started for it, its own Leat shop, and its own
// closed bills for email receipts.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Auth, DeviceIdentity } from '../auth.js';
import { withTx } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import type { Mailer } from '../lib/mailer.js';
import type { Dojo } from '../payments/dojo.js';
import { LeatError, type Leat } from '../integrations/leat.js';

export type ReceiptMessage = (ctx: { siteId: number; deviceId: string }, orderId: string) => Promise<{ subject: string; text: string; html: string }>;

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
const Uuid = z.uuid();
const Pence = z.number().int().min(1).max(10_000_000);
// Idempotency keys for Dojo: our own row ids, sometimes with a suffix (holds).
const Key = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);

export async function proxyRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool; auth: Auth; dojo: Dojo | null; leat: Leat | null; mailer: Mailer | null; receiptMessage?: ReceiptMessage;
}) {
  const { pool, auth, dojo, leat, mailer } = opts;
  app.addHook('preHandler', auth.hubHook);
  const ctx = (d: DeviceIdentity) => ({ siteId: d.siteId, deviceId: d.id });

  const note = (d: DeviceIdentity, kind: 'intent' | 'session' | 'leat', ref: string) =>
    withTx(pool, ctx(d), (c) => c.query(`insert into proxy_ref (kind, ref, site_id) values ($1, $2, app_site()) on conflict do nothing`, [kind, ref]));
  const owns = async (d: DeviceIdentity, kind: 'intent' | 'session' | 'leat', ref: string) => {
    const ok = await withTx(pool, ctx(d), (c) => c.query(`select 1 from proxy_ref where kind = $1 and ref = $2`, [kind, ref]));
    if (!ok.rowCount) throw new HttpError(404, 'card_not_found', 'Not one of this site\'s');
  };
  const terminals = (d: DeviceIdentity) => withTx(pool, ctx(d), async (c) => new Set((await c.query<{ t: string }>(
    `select dojo_terminal_id as t from device where site_id = app_site() and revoked_at is null and dojo_terminal_id is not null`)).rows.map((r) => r.t)));

  // ------------------------------------------------------------------ Dojo
  // Answers are wrapped as { result }, so a plain string (a Leat transaction id) stays JSON.
  app.post('/v1/proxy/dojo', async (req) => ({ result: (await dojoOp(req)) ?? null }));
  const dojoOp = async (req: import('fastify').FastifyRequest): Promise<unknown> => {
    if (!dojo) throw new HttpError(503, 'card_not_configured', 'Card payments are not set up yet');
    const d = req.device!;
    const b = z.object({ op: z.string().max(30), args: z.array(z.unknown()).max(4) }).strict().parse(req.body);
    const a = b.args;
    switch (b.op) {
      case 'createIntent': {
        const p = z.object({
          amountPence: Pence, reference: z.string().max(60),
          metadata: z.record(z.string().max(40), z.string().max(120)).refine((m) => Object.keys(m).length <= 10),
          hold: z.object({ expireIn: z.string().regex(/^\d{1,2}\.\d{2}:\d{2}:\d{2}$/) }).strict().optional(),
        }).strict().parse(a[0]);
        const site = (await pool.query<{ code: string }>(`select code from site where id = $1`, [d.siteId])).rows[0]!.code;
        const intent = await dojo.createIntent({ ...p, metadata: { ...p.metadata, site } });
        await note(d, 'intent', intent.id);
        return intent;
      }
      case 'setAmount': { const id = Id.parse(a[0]); await owns(d, 'intent', id); await dojo.setAmount(id, Pence.parse(a[1])); return {}; }
      case 'capture': { const id = Id.parse(a[0]); await owns(d, 'intent', id); return dojo.capture(id, Pence.parse(a[1]), Key.parse(a[2])); }
      case 'reverse': { const id = Id.parse(a[0]); await owns(d, 'intent', id); await dojo.reverse(id, Key.parse(a[1])); return {}; }
      case 'getIntent': { const id = Id.parse(a[0]); await owns(d, 'intent', id); return dojo.getIntent(id); }
      case 'refund': {
        const id = Id.parse(a[0]); await owns(d, 'intent', id);
        return dojo.refund(id, Pence.parse(a[1]), Key.parse(a[2]), z.string().max(200).parse(a[3]));
      }
      case 'startSession': {
        const terminal = Id.parse(a[0]); const id = Id.parse(a[1]);
        if (!(await terminals(d)).has(terminal)) throw new HttpError(403, 'card_not_found', 'That card machine is not linked to a till at this site');
        await owns(d, 'intent', id);
        const s = await dojo.startSession(terminal, id);
        await note(d, 'session', s.id);
        return s;
      }
      case 'getSession': { const id = Id.parse(a[0]); await owns(d, 'session', id); return dojo.getSession(id); }
      case 'cancelSession': { const id = Id.parse(a[0]); await owns(d, 'session', id); await dojo.cancelSession(id); return {}; }
      case 'signature': { const id = Id.parse(a[0]); await owns(d, 'session', id); await dojo.signature(id, z.boolean().parse(a[1])); return {}; }
      case 'terminals': { const mine = await terminals(d); return (await dojo.terminals()).filter((t) => mine.has(t.id)); }
      default: throw new HttpError(400, 'bad_request', 'Unknown card request');
    }
  };

  // ------------------------------------------------------------------ Leat
  app.post('/v1/proxy/leat', async (req, reply) => {
    if (!leat) throw new HttpError(503, 'leat_not_configured', 'Leat is not connected');
    const L = leat;
    const d = req.device!;
    const b = z.object({ op: z.string().max(40), args: z.array(z.unknown()).max(4) }).strict().parse(req.body);
    const a = b.args;
    const shop = (await pool.query<{ s: string | null }>(`select leat_shop_uuid as s from site where id = $1`, [d.siteId])).rows[0]?.s;
    const myShop = (v: unknown) => { const s = Uuid.parse(v); if (!shop || s.toLowerCase() !== shop.toLowerCase()) throw new HttpError(403, 'not_this_site', 'Not this site\'s Leat shop'); return s; };
    const S = z.string().max(200);
    const NS = S.nullable();
    try {
      return { result: (await leatOp()) ?? null };
    } catch (e) {
      // Leat's own failures go back as they are, including "we could not tell whether it worked".
      if (e instanceof LeatError) return reply.status(502).send({ error: 'leat', message: e.message, status: e.status ?? null, unknown: e.unknown });
      throw e;
    }
    async function leatOp(): Promise<unknown> {
      switch (b.op) {
        case 'findContactByIdentifier': return await L.findContactByIdentifier(S.parse(a[0]));
        case 'findContactByEmail': return await L.findContactByEmail(S.parse(a[0]));
        case 'contact': return await L.contact(Uuid.parse(a[0]));
        case 'rewards': return await L.rewards(a[0] == null ? undefined : Uuid.parse(a[0]), a[1] == null ? undefined : myShop(a[1]));
        case 'rewardReception': { const r = await L.rewardReception(Uuid.parse(a[0]), Uuid.parse(a[1]), myShop(a[2])); await note(d, 'leat', r); return r; }
        case 'reverseRewardReception': { const id = Uuid.parse(a[0]); await owns(d, 'leat', id); await L.reverseRewardReception(id); return null; }
        case 'creditReception': {
          const r = await L.creditReception(Uuid.parse(a[0]), myShop(a[1]), z.number().int().min(0).max(10_000_000).parse(a[2]), S.parse(a[3]));
          await note(d, 'leat', r.uuid); return r;
        }
        case 'reverseCreditReception': { const id = Uuid.parse(a[0]); await owns(d, 'leat', id); await L.reverseCreditReception(id); return null; }
        case 'findVoucher': return await L.findVoucher(S.parse(a[0]));
        case 'lockVoucher': return await L.lockVoucher(Uuid.parse(a[0]));
        case 'releaseVoucher': await L.releaseVoucher(Uuid.parse(a[0]), S.parse(a[1])); return null;
        case 'redeemVoucher': await L.redeemVoucher(S.parse(a[0]), a[1] == null ? null : Uuid.parse(a[1]), NS.parse(a[2] ?? null)); return null;
        case 'findGiftcard': return await L.findGiftcard(S.parse(a[0]));
        case 'giftcardTransaction': {
          const r = await L.giftcardTransaction(myShop(a[0]), Uuid.parse(a[1]), z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0).parse(a[2]));
          await note(d, 'leat', r); return r;
        }
        case 'prepaidTransaction': {
          const r = await L.prepaidTransaction(Uuid.parse(a[0]), myShop(a[1]), z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0).parse(a[2]));
          await note(d, 'leat', r); return r;
        }
        default: throw new HttpError(400, 'bad_request', 'Unknown Leat request');
      }
    }
  });

  // ------------------------------------------------------------------ email receipts
  // The cloud builds the receipt from the bill the site has already sent up, so a site PC can
  // only ever send its own guests their own receipts, never a message of its own making.
  const sent = new Map<number, number[]>();
  app.post('/v1/proxy/email', async (req) => {
    if (!mailer || !opts.receiptMessage) throw new HttpError(503, 'email_not_configured', 'Email receipts are not set up yet');
    const d = req.device!;
    const b = z.object({ orderId: Uuid, email: z.string().trim().toLowerCase().max(120).pipe(z.email()) }).strict().parse(req.body);
    if (/[\r\n]/.test(b.email)) throw new HttpError(400, 'bad_request', 'That is not an email address');
    const now = Date.now();
    const recent = (sent.get(d.siteId) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= 200) throw new HttpError(429, 'rate_limited', 'Too many email receipts from this site this hour');
    const message = await opts.receiptMessage(ctx(d), b.orderId);
    recent.push(now); sent.set(d.siteId, recent);
    await mailer.send(b.email, message.subject, message.text, message.html);
    return { sent: true };
  });
}
