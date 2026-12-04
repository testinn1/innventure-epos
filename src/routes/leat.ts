import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { withTx, type ActorContext } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { maskEmail } from '../lib/mailer.js';
import { LeatError, type Leat, type LeatContact } from '../integrations/leat.js';

const Uuid = z.uuid();
// What a scanner or a person types: a card number, a QR code value, a voucher or gift card code.
const Code = z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9_-]+$/, 'That code has characters a Leat code never has');

/** "j***@example.com · 1,240 points": enough for staff to know they have the right person. */
const labelOf = (c: LeatContact) => (c.email ? maskEmail(c.email) : `Leat customer ${c.uuid.slice(0, 8)}`);

/**
 * Leat on the till: find the guest, attach them to the bill, use their rewards and vouchers,
 * and pay with a Leat gift card or their prepaid balance. Points are given by the queue when
 * the bill closes (migration 021).
 */
export function leatRoutes(app: FastifyInstance, opts: {
  pool: pg.Pool;
  leat: Leat | null;
  ctxOf: (req: FastifyRequest) => ActorContext;
  loadOrder: (c: pg.PoolClient, id: string) => Promise<unknown>;
}) {
  const { pool, leat, ctxOf, loadOrder } = opts;
  const need = () => { if (!leat) throw new HttpError(503, 'leat_not_configured', 'Leat is not connected yet'); return leat; };
  const idOf = (req: FastifyRequest) => Uuid.parse((req.params as { id: string }).id);

  /** Leat said no, or could not be reached: a plain message for the till. */
  const fail = (e: unknown): never => {
    if (e instanceof HttpError) throw e;
    if (e instanceof LeatError) throw new HttpError(e.status && e.status < 500 ? 409 : 502, 'leat', e.message);
    throw e;
  };

  async function shopOf(c: pg.PoolClient) {
    const shop = (await c.query<{ s: string | null }>(`select leat_shop_uuid as s from site where id = app_site()`)).rows[0]?.s;
    if (!shop) throw new HttpError(409, 'leat_no_shop', 'This site is not linked to a Leat shop yet (back office, Leat)');
    return shop;
  }

  async function orderInfo(c: pg.PoolClient, id: string) {
    const o = (await c.query<{ status: string; training: boolean; leat_contact_uuid: string | null }>(
      `select status, training, leat_contact_uuid from guest_order where id = $1`, [id])).rows[0];
    if (!o) throw new HttpError(404, 'not_found', 'Order not found');
    if (o.status !== 'open') throw new HttpError(409, 'not_open', 'This bill is closed');
    if (o.training) throw new HttpError(409, 'training', 'Training bills cannot use Leat');
    return o;
  }

  /**
   * The customer, their points and prepaid balance, and the rewards they can have now.
   * Leat is asked outside any database transaction, so a slow Leat never ties up the database.
   */
  async function describe(req: FastifyRequest, contact: LeatContact) {
    const { shop, links } = await withTx(pool, ctxOf(req), async (c) => ({
      shop: (await c.query<{ s: string | null }>(`select leat_shop_uuid as s from site where id = app_site()`)).rows[0]?.s ?? undefined,
      links: (await c.query<{ leat_uuid: string; rule_id: number; scope: string }>(
        `select l.leat_uuid, l.rule_id, r.scope from leat_link l join discount_rule r on r.id = l.rule_id
          where l.kind = 'reward' and r.active and r.leat_only`)).rows,
    }));
    const rewards = (await need().rewards(contact.uuid, shop).catch(fail))
      .filter((r) => r.active && links.some((l) => l.leat_uuid === r.uuid))
      .map((r) => ({ ...r, scope: links.find((l) => l.leat_uuid === r.uuid)!.scope, affordable: r.requiredCredits <= contact.credits }));
    return { uuid: contact.uuid, label: labelOf(contact), credits: contact.credits, prepaidPence: contact.prepaidPence, rewards };
  }

  // Find a guest by their Leat card or QR code, or by email.
  app.post('/v1/leat/find', async (req) => {
    const b = z.union([
      z.object({ code: Code }).strict(),
      z.object({ email: z.string().trim().toLowerCase().max(120).pipe(z.email()) }).strict(),
    ]).parse(req.body);
    const l = need();
    const contact = await ('code' in b ? l.findContactByIdentifier(b.code) : l.findContactByEmail(b.email)).catch(fail);
    if (!contact) throw new HttpError(404, 'not_found', 'Leat does not know that card or email');
    return describe(req, contact);
  });

  // Attach the guest to the bill. The server looks them up again rather than trusting the till.
  app.post('/v1/orders/:id/leat/customer', async (req) => {
    const id = idOf(req);
    const b = z.object({ contactUuid: Uuid.nullable() }).strict().parse(req.body);
    const contact = b.contactUuid ? await need().contact(b.contactUuid).catch(fail) : null;
    const order = await withTx(pool, ctxOf(req), async (c) => {
      await orderInfo(c, id);
      await c.query(`update guest_order set leat_contact_uuid = $2, leat_contact_label = $3 where id = $1`,
        [id, contact?.uuid ?? null, contact ? labelOf(contact) : null]);
      return loadOrder(c, id);
    });
    return { order, customer: contact ? await describe(req, contact) : null };
  });

  app.get('/v1/orders/:id/leat/customer', async (req) => {
    const id = idOf(req);
    const uuid = (await withTx(pool, ctxOf(req), (c) => c.query<{ u: string | null }>(`select leat_contact_uuid as u from guest_order where id = $1`, [id]))).rows[0]?.u;
    if (!uuid) return { customer: null };
    const contact = await need().contact(uuid).catch(fail);
    return { customer: await describe(req, contact) };
  });

  /** Adds the claim's discount, or undoes the claim in Leat if the discount cannot go on. */
  async function addClaimDiscount(id: string, claimId: string, ruleId: number, lineId: string | undefined, req: FastifyRequest, undo: () => Promise<void>) {
    try {
      return await withTx(pool, ctxOf(req), async (c) => {
        await c.query(
          `insert into order_discount (order_id, site_id, line_id, rule_id, name, kind, added_by, leat_claim_id)
           values ($1, app_site(), $2, $3, '', '', app_staff(), $4)`, [id, lineId ?? null, ruleId, claimId]);
        return loadOrder(c, id);
      });
    } catch (e) {
      await undo().catch((err) => req.log.error({ err, claimId }, 'Leat claim could not be undone; check it in Leat'));
      await withTx(pool, ctxOf(req), (c) => c.query(`update leat_claim set status = 'failed', detail = $2 where id = $1`,
        [claimId, (e instanceof Error ? e.message : 'discount not added').slice(0, 300)])).catch(() => {});
      throw e;
    }
  }

  // Use one of the guest's rewards: Leat takes the points now, and gives them back if the
  // discount comes off the bill again.
  app.post('/v1/orders/:id/leat/reward', async (req) => {
    const id = idOf(req);
    const b = z.object({ rewardUuid: Uuid, lineId: Uuid.optional() }).strict().parse(req.body);
    const l = need();
    const prep = await withTx(pool, ctxOf(req), async (c) => {
      const o = await orderInfo(c, id);
      if (!o.leat_contact_uuid) throw new HttpError(409, 'no_customer', 'Add the Leat customer to the bill first');
      const link = (await c.query<{ rule_id: number; name: string; scope: string }>(
        `select l.rule_id, l.name, r.scope from leat_link l join discount_rule r on r.id = l.rule_id
          where l.kind = 'reward' and l.leat_uuid = $1 and r.active and r.leat_only`, [b.rewardUuid])).rows[0];
      if (!link) throw new HttpError(409, 'not_linked', 'That reward is not set up for the tills yet (back office, Leat)');
      if (link.scope === 'line' && !b.lineId) throw new HttpError(400, 'bad_request', 'Choose the item the reward is for');
      return { contact: o.leat_contact_uuid, shop: await shopOf(c), link };
    });
    const reception = await l.rewardReception(prep.contact, b.rewardUuid, prep.shop).catch(fail);
    const claimId = (await withTx(pool, ctxOf(req), (c) => c.query<{ id: string }>(
      `insert into leat_claim (order_id, site_id, kind, leat_uuid, link_uuid, name, reception_uuid, created_by)
       values ($1, app_site(), 'reward', $2, $2, $3, $4, app_staff()) returning id`,
      [id, b.rewardUuid, prep.link.name, reception]))).rows[0]!.id;
    return addClaimDiscount(id, claimId, prep.link.rule_id, b.lineId, req, () => l.reverseRewardReception(reception));
  });

  // A voucher: checked and locked in Leat now, redeemed when the bill is paid, released if
  // the discount comes off.
  app.post('/v1/orders/:id/leat/voucher', async (req) => {
    const id = idOf(req);
    const b = z.object({ code: Code, lineId: Uuid.optional() }).strict().parse(req.body);
    const l = need();
    const v = await l.findVoucher(b.code).catch(fail);
    if (!v) throw new HttpError(404, 'not_found', 'Leat does not know that voucher');
    if (v.redeemed) throw new HttpError(409, 'used', 'That voucher has already been used');
    if (v.expires && new Date(v.expires).getTime() < Date.now()) throw new HttpError(409, 'expired', 'That voucher has expired');
    if (!v.promotionUuid) throw new HttpError(409, 'not_linked', 'That voucher is not set up for the tills yet');
    const link = await withTx(pool, ctxOf(req), async (c) => {
      const o = await orderInfo(c, id);
      if (v.contactUuid && o.leat_contact_uuid && v.contactUuid !== o.leat_contact_uuid) {
        throw new HttpError(409, 'other_customer', 'That voucher belongs to a different Leat customer');
      }
      const row = (await c.query<{ rule_id: number; name: string; scope: string }>(
        `select l.rule_id, l.name, r.scope from leat_link l join discount_rule r on r.id = l.rule_id
          where l.kind = 'promotion' and l.leat_uuid = $1 and r.active and r.leat_only`, [v.promotionUuid])).rows[0];
      if (!row) throw new HttpError(409, 'not_linked', 'That voucher is not set up for the tills yet (back office, Leat)');
      if (row.scope === 'line' && !b.lineId) throw new HttpError(400, 'bad_request', 'Choose the item the voucher is for');
      const held = await c.query(`select 1 from leat_claim where leat_uuid = $1 and kind = 'voucher' and status = 'held'`, [v.uuid]);
      if (held.rowCount) throw new HttpError(409, 'in_use', 'That voucher is already on an open bill');
      return row;
    });
    const releaseKey = await l.lockVoucher(v.uuid).catch(fail);
    let claimId: string;
    try {
      claimId = (await withTx(pool, ctxOf(req), (c) => c.query<{ id: string }>(
        `insert into leat_claim (order_id, site_id, kind, leat_uuid, link_uuid, name, code, release_key, created_by)
         values ($1, app_site(), 'voucher', $2, $3, $4, $5, $6, app_staff()) returning id`,
        [id, v.uuid, v.promotionUuid, `${link.name} (${v.code})`.slice(0, 120), v.code, releaseKey]))).rows[0]!.id;
    } catch (e) {
      await l.releaseVoucher(v.uuid, releaseKey).catch(() => {});
      throw e;
    }
    return addClaimDiscount(id, claimId, link.rule_id, b.lineId, req, () => l.releaseVoucher(v.uuid, releaseKey));
  });

  // Gift card balance, before taking a payment from it.
  app.post('/v1/leat/giftcard', async (req) => {
    const b = z.object({ code: Code }).strict().parse(req.body);
    const g = await need().findGiftcard(b.code).catch(fail);
    if (!g) throw new HttpError(404, 'not_found', 'Leat does not know that gift card');
    return { uuid: g.uuid, balancePence: g.balancePence, active: g.active, expires: g.expires, label: `…${g.hash.slice(-4)}` };
  });

  /**
   * A Leat gift card or prepaid payment. The attempt is written first; Leat takes the money;
   * then the payment is recorded against that attempt. If Leat cannot be reached mid-way the
   * attempt is "unknown" and a manager checks it in Leat before anything else is taken.
   */
  async function leatPay(req: FastifyRequest, kind: 'giftcard' | 'prepaid', id: string, amountPence: number, key: string, code?: string) {
    const l = need();
    // A repeat of the same request returns what happened the first time.
    const prior = (await withTx(pool, ctxOf(req), (c) => c.query<{ status: string; detail: string | null }>(
      `select status, detail from leat_payment where order_id = $1 and idempotency_key = $2`, [id, key]))).rows[0];
    if (prior) {
      if (prior.status === 'approved') return withTx(pool, ctxOf(req), (c) => loadOrder(c, id));
      throw new HttpError(409, 'leat_payment_' + prior.status, prior.detail ?? 'That payment did not go through');
    }
    let giftcardUuid: string | null = null;
    let label: string | null = null;
    if (kind === 'giftcard') {
      const g = await l.findGiftcard(code!).catch(fail);
      if (!g) throw new HttpError(404, 'not_found', 'Leat does not know that gift card');
      if (!g.active) throw new HttpError(409, 'inactive', 'That gift card is not active');
      if (g.expires && new Date(g.expires).getTime() < Date.now()) throw new HttpError(409, 'expired', 'That gift card has expired');
      if (g.balancePence < amountPence) throw new HttpError(409, 'balance', `The gift card has £${(g.balancePence / 100).toFixed(2)} left`);
      giftcardUuid = g.uuid; label = `…${g.hash.slice(-4)}`;
    }
    const start = await withTx(pool, ctxOf(req), async (c) => {
      const o = await orderInfo(c, id);
      if (kind === 'prepaid' && !o.leat_contact_uuid) throw new HttpError(409, 'no_customer', 'Add the Leat customer to the bill first');
      const live = await c.query(`select 1 from leat_payment where order_id = $1 and status in ('started', 'unknown')`, [id]);
      if (live.rowCount) throw new HttpError(409, 'leat_payment_open', 'A Leat payment on this bill needs checking first');
      const shop = await shopOf(c);
      const row = (await c.query<{ id: string }>(
        `insert into leat_payment (order_id, site_id, idempotency_key, kind, giftcard_uuid, contact_uuid, card_label, amount_pence, staff_id, device_id)
         values ($1, app_site(), $2, $3, $4, $5, $6, $7, app_staff(), app_device()) returning id`,
        [id, key, kind, giftcardUuid, kind === 'prepaid' ? o.leat_contact_uuid : null, label, amountPence])).rows[0]!;
      return { attempt: row.id, shop, contact: o.leat_contact_uuid };
    });
    if (kind === 'prepaid') {
      const contact = await l.contact(start.contact!).catch(async (e) => { await settle(req, start.attempt, 'failed', null, 'Could not read the prepaid balance'); return fail(e); });
      if (contact.prepaidPence < amountPence) {
        await settle(req, start.attempt, 'failed', null, 'Not enough prepaid balance');
        throw new HttpError(409, 'balance', `Their prepaid balance is £${(contact.prepaidPence / 100).toFixed(2)}`);
      }
    }
    let tx: string;
    try {
      tx = kind === 'giftcard'
        ? await l.giftcardTransaction(start.shop, giftcardUuid!, -amountPence)
        : await l.prepaidTransaction(start.contact!, start.shop, -amountPence);
    } catch (e) {
      const unknown = e instanceof LeatError && e.unknown;
      const msg = e instanceof Error ? e.message : 'Leat did not take the payment';
      await settle(req, start.attempt, unknown ? 'unknown' : 'failed', null, msg);
      throw new HttpError(unknown ? 502 : 409, unknown ? 'leat_unknown' : 'leat',
        unknown ? 'Leat did not answer. A manager must check this in Leat before taking it again.' : msg);
    }
    return withTx(pool, ctxOf(req), async (c) => {
      await c.query(`update leat_payment set status = 'approved', transaction_uuid = $2 where id = $1 and status = 'started'`, [start.attempt, tx]);
      await c.query(
        `insert into payment (order_id, site_id, idempotency_key, tender, amount_pence, tendered_pence, provider_ref, taken_by, taken_device)
         values ($1, app_site(), $2, $3, $4, $4, $5, app_staff(), app_device())`, [id, key, kind, amountPence, tx]);
      return loadOrder(c, id);
    }).catch(async (e) => {
      // Leat has the money but the bill could not record it: give it straight back.
      req.log.error({ err: e, attempt: start.attempt }, 'Leat payment taken but not recorded; reversing');
      const back = kind === 'giftcard' ? l.giftcardTransaction(start.shop, giftcardUuid!, amountPence) : l.prepaidTransaction(start.contact!, start.shop, amountPence);
      await back.then(() => settle(req, start.attempt, 'failed', null, 'Recorded failed; money put back in Leat'))
        .catch(() => settle(req, start.attempt, 'unknown', null, 'Taken in Leat but not recorded; check in Leat'));
      throw e;
    });
  }

  async function settle(req: FastifyRequest, attempt: string, status: string, tx: string | null, detail: string) {
    await withTx(pool, ctxOf(req), (c) => c.query(
      `update leat_payment set status = $2, transaction_uuid = coalesce($3, transaction_uuid), detail = $4 where id = $1`,
      [attempt, status, tx, detail.slice(0, 300)])).catch((err) => req.log.error({ err, attempt }, 'could not record Leat payment state'));
  }

  const Pay = z.object({ idempotencyKey: Uuid, amountPence: z.number().int().min(1).max(1_000_000) });
  app.post('/v1/orders/:id/leat/giftcard/pay', async (req) => {
    const b = Pay.extend({ code: Code }).strict().parse(req.body);
    return leatPay(req, 'giftcard', idOf(req), b.amountPence, b.idempotencyKey, b.code);
  });
  app.post('/v1/orders/:id/leat/prepaid/pay', async (req) => {
    const b = Pay.strict().parse(req.body);
    return leatPay(req, 'prepaid', idOf(req), b.amountPence, b.idempotencyKey);
  });
}

/** Refunding a gift card or prepaid payment puts the money back on the card or balance. */
/** Gives money back onto the gift card or prepaid balance a payment came from. Leat is asked outside the database transaction. */
export async function leatRefund(pool: pg.Pool, ctx: ActorContext, leat: Leat, paymentId: string, amountPence: number) {
  const p = await withTx(pool, ctx, async (c) => (await c.query<{ tender: string; giftcard_uuid: string | null; contact_uuid: string | null; shop: string | null }>(
    `select p.tender, lp.giftcard_uuid, lp.contact_uuid, s.leat_shop_uuid as shop
       from payment p join leat_payment lp on lp.transaction_uuid::text = p.provider_ref and lp.order_id = p.order_id
       join site s on s.id = p.site_id where p.id = $1`, [paymentId])).rows[0]);
  if (!p || !p.shop) throw new LeatError('The Leat payment or shop could not be found');
  return p.tender === 'giftcard'
    ? leat.giftcardTransaction(p.shop, p.giftcard_uuid!, amountPence)
    : leat.prepaidTransaction(p.contact_uuid!, p.shop, amountPence);
}
