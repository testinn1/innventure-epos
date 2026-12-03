// A stand-in for Leat's v3 client API, enough to test the till against.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { makeLeat } from '../src/integrations/leat.js';

export const LEAT_TOKEN = 'leat-test-token-0123456789abcdef';
const BASE = '/api/v3/oauth/clients';

export async function startFakeLeat() {
  const shop = { uuid: randomUUID(), name: 'Rusty Gun' };
  const contacts = new Map<string, { uuid: string; email: string; card: string; credits: number; prepaid: number }>();
  const rewards = [
    { uuid: randomUUID(), title: 'Free pint', required_credits: 100, active: true },
    { uuid: randomUUID(), title: '£5 off', required_credits: 250, active: true },
  ];
  const promotion = { uuid: randomUUID(), name: '20% off food' };
  const vouchers = new Map<string, { uuid: string; code: string; redeemed: boolean; lockKey: string | null; contact: string | null }>();
  const giftcards = new Map<string, { uuid: string; hash: string; cents: number; active: boolean }>();
  const receptions = new Map<string, { kind: 'credit' | 'reward'; contact: string; credits: number; reversed: boolean; unit_value?: number; pos?: string }>();
  const transactions: { kind: string; uuid: string; amount: number; card: string }[] = [];
  const state = { down: false, hang: false, calls: [] as string[] };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const send = (code: number, data?: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(code < 300 ? { data, meta: {} } : data)); };
      if (req.headers.authorization !== `Bearer ${LEAT_TOKEN}`) return send(401, { message: 'Unauthenticated' });
      const url = new URL(req.url!, 'http://x');
      if (!url.pathname.startsWith(BASE)) return send(404, { message: 'Not found' });
      const path = url.pathname.slice(BASE.length);
      const q = url.searchParams;
      const b = new URLSearchParams(raw);
      state.calls.push(`${req.method} ${path}`);
      if (state.hang && req.method === 'POST') return; // never answers: the client times out
      if (state.down) return send(503, { message: 'Down for maintenance' });
      const contactJson = (c: { uuid: string; email: string; credits: number; prepaid: number }) =>
        ({ uuid: c.uuid, email: c.email, credit_balance: { balance: c.credits }, prepaid_balance: { balance: c.prepaid } });
      let m: RegExpMatchArray | null;

      if (req.method === 'GET' && path === '/contact-identifiers/find') {
        const c = [...contacts.values()].find((x) => x.card === q.get('contact_identifier_value'));
        return c ? send(200, { hash: c.card, contact: { uuid: c.uuid } }) : send(404, { message: 'Not found' });
      }
      if (req.method === 'GET' && path === '/contacts/find-one-by') {
        const c = [...contacts.values()].find((x) => x.email === q.get('email'));
        return c ? send(200, contactJson(c)) : send(404, { message: 'Not found' });
      }
      if (req.method === 'GET' && (m = path.match(/^\/contacts\/([0-9a-f-]{36})$/))) {
        const c = contacts.get(m[1]!); return c ? send(200, contactJson(c)) : send(404, { message: 'Not found' });
      }
      if (req.method === 'GET' && path === '/rewards') return send(200, rewards);
      if (req.method === 'GET' && path === '/shops') return send(200, [shop]);
      if (req.method === 'GET' && path === '/promotions') return send(200, [promotion]);
      if (req.method === 'POST' && path === '/reward-receptions') {
        const c = contacts.get(b.get('contact_uuid')!); const r = rewards.find((x) => x.uuid === b.get('reward_uuid'));
        if (!c || !r) return send(404, { message: 'Not found' });
        if (b.get('shop_uuid') !== shop.uuid) return send(422, { message: 'Unknown shop' });
        if (c.credits < r.required_credits) return send(422, { message: 'Not enough credits' });
        c.credits -= r.required_credits;
        const uuid = randomUUID(); receptions.set(uuid, { kind: 'reward', contact: c.uuid, credits: r.required_credits, reversed: false });
        return send(201, { uuid });
      }
      if (req.method === 'POST' && (m = path.match(/^\/(reward|credit)-receptions\/([0-9a-f-]{36})\/reverse$/))) {
        const r = receptions.get(m[2]!); if (!r) return send(404, { message: 'Not found' });
        if (r.reversed) return send(422, { message: 'Already reversed' });
        const c = contacts.get(r.contact)!;
        c.credits += r.kind === 'reward' ? r.credits : -r.credits; r.reversed = true;
        return send(200, { uuid: m[2] });
      }
      if (req.method === 'POST' && path === '/credit-receptions') {
        const c = contacts.get(b.get('contact_uuid')!); if (!c) return send(404, { message: 'Not found' });
        const credits = Math.floor(Number(b.get('unit_value')));
        c.credits += credits;
        const uuid = randomUUID();
        receptions.set(uuid, { kind: 'credit', contact: c.uuid, credits, reversed: false, unit_value: Number(b.get('unit_value')), pos: b.get('pos_transaction_id') ?? undefined });
        return send(201, { uuid, credits });
      }
      if (req.method === 'GET' && path === '/vouchers/find') {
        const v = [...vouchers.values()].find((x) => x.code === q.get('code'));
        return v ? send(200, { uuid: v.uuid, code: v.code, name: 'Voucher', status: v.redeemed ? 'REDEEMED' : 'ACTIVE', is_redeemed: v.redeemed,
          promotion: { uuid: promotion.uuid, name: promotion.name }, contact: v.contact ? { uuid: v.contact } : null, expiration_date: null })
          : send(404, { message: 'Not found' });
      }
      if (req.method === 'POST' && (m = path.match(/^\/vouchers\/([0-9a-f-]{36})\/(lock|release)$/))) {
        const v = [...vouchers.values()].find((x) => x.uuid === m![1]); if (!v) return send(404, { message: 'Not found' });
        if (m[2] === 'lock') { if (v.lockKey) return send(422, { message: 'Voucher is locked' }); v.lockKey = randomUUID(); return send(200, { lock: { release_key: v.lockKey } }); }
        if (v.lockKey !== b.get('release_key')) return send(422, { message: 'Wrong release key' });
        v.lockKey = null; return send(200, { uuid: v.uuid });
      }
      if (req.method === 'POST' && path === '/vouchers/redeem') {
        const v = [...vouchers.values()].find((x) => x.code === b.get('code')); if (!v) return send(404, { message: 'Not found' });
        if (v.redeemed) return send(422, { message: 'Already redeemed' });
        if (v.lockKey && v.lockKey !== b.get('release_key')) return send(422, { message: 'Voucher is locked' });
        v.redeemed = true; v.lockKey = null; return send(200, { uuid: v.uuid });
      }
      if (req.method === 'GET' && path === '/giftcards/find-one-by') {
        const g = giftcards.get(q.get('hash')!);
        return g ? send(200, { uuid: g.uuid, hash: g.hash, amount_in_cents: g.cents, active: g.active, expiration_date: null }) : send(404, { message: 'Not found' });
      }
      if (req.method === 'POST' && path === '/giftcard-transactions') {
        const g = [...giftcards.values()].find((x) => x.uuid === b.get('giftcard_uuid')); if (!g) return send(404, { message: 'Not found' });
        const amount = Number(b.get('amount_in_cents'));
        if (g.cents + amount < 0) return send(422, { message: 'Not enough balance' });
        g.cents += amount; const uuid = randomUUID(); transactions.push({ kind: 'giftcard', uuid, amount, card: g.hash });
        return send(201, { uuid, amount_in_cents: amount });
      }
      if (req.method === 'POST' && path === '/prepaid-transactions') {
        const c = contacts.get(b.get('contact_uuid')!); if (!c) return send(404, { message: 'Not found' });
        const amount = Number(b.get('amount_in_cents'));
        if (c.prepaid + amount < 0) return send(422, { message: 'Not enough balance' });
        c.prepaid += amount; const uuid = randomUUID(); transactions.push({ kind: 'prepaid', uuid, amount, card: c.uuid });
        return send(201, { uuid, amount_in_cents: amount });
      }
      return send(404, { message: 'Not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url, shop, rewards, promotion, contacts, vouchers, giftcards, receptions, transactions, state,
    leat: makeLeat({ baseUrl: url, token: LEAT_TOKEN, timeoutMs: 800 }),
    contact(p: { email?: string; credits?: number; prepaid?: number } = {}) {
      const c = { uuid: randomUUID(), email: p.email ?? `guest${contacts.size}@example.com`, card: `CARD${randomUUID().slice(0, 8).toUpperCase()}`, credits: p.credits ?? 0, prepaid: p.prepaid ?? 0 };
      contacts.set(c.uuid, c); return c;
    },
    voucher(contact: string | null = null) {
      const v = { uuid: randomUUID(), code: `V${randomUUID().slice(0, 8).toUpperCase()}`, redeemed: false, lockKey: null, contact };
      vouchers.set(v.code, v); return v;
    },
    giftcard(cents: number) {
      const g = { uuid: randomUUID(), hash: `GC${randomUUID().slice(0, 10).toUpperCase()}`, cents, active: true };
      giftcards.set(g.hash, g); return g;
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
