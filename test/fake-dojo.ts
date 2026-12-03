import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { makeDojo } from '../src/payments/dojo.js';

export const FAKE_KEY = 'sk_sandbox_fake_key_0123456789abcdef';

type Outcome = 'Captured' | 'Declined' | 'Canceled' | 'signature' | 'wrongAmount' | 'wrongBill' | 'stayBusy'
  | 'tip' | 'lost' | 'lostButCaptured' | 'cardOnMachine';

/**
 * A stand-in for Dojo's API, close enough to exercise the real client: it checks the key,
 * version and terminal headers, keeps payment intents and terminal sessions, and lets a test
 * decide what the card machine does next.
 */
export async function startFakeDojo() {
  const intents = new Map<string, { id: string; status: string; amount: { value: number; currencyCode: string }; totalAmount?: { value: number; currencyCode: string }; reference: string; metadata: Record<string, string>; manual?: boolean; expireIn?: string; captures?: { id: string; amount: number; key: string }[] }>();
  const sessions = new Map<string, { id: string; intentId: string; terminalId: string; status: string; outcome: Outcome; events: string[] }>();
  const refunds: { intentId: string; amount: number; key: string }[] = [];
  const terminals = [
    { id: 'tm_rusty_bar_1', status: 'Available', properties: { tid: '12345678', name: 'Bar 1' } },
    { id: 'tm_rusty_bar_2', status: 'Available', properties: { tid: '12345679', name: 'Bar 2' } },
  ];
  const state = { next: 'Captured' as Outcome, seq: 0, refundFails: false, raiseFails: false, captureHangs: false };

  const body = (req: IncomingMessage) => new Promise<Record<string, unknown>>((res) => {
    let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => res(s ? JSON.parse(s) : {}));
  });

  function capture(sess: { intentId: string; status: string }, how: Outcome) {
    const i = intents.get(sess.intentId)!;
    // A pre-authorisation stops at Authorized: nothing is taken until it is captured.
    sess.status = i.manual ? 'Authorized' : 'Captured';
    i.status = i.manual ? 'Authorized' : 'Captured';
    i.totalAmount = { ...i.amount, value: i.amount.value + (how === 'tip' ? 250 : 0) };
    if (how === 'wrongAmount') i.amount = { ...i.amount, value: i.amount.value - 100 };
    if (how === 'wrongBill') i.metadata = { ...i.metadata, orderId: '00000000-0000-0000-0000-000000000000' };
  }

  const server = createServer(async (req, res) => {
    const send = (code: number, j?: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(j === undefined ? '' : JSON.stringify(j)); };
    if (req.headers.authorization !== `Basic ${FAKE_KEY}` || !req.headers.version) return send(401, { title: 'Unauthorized' });
    const url = new URL(req.url!, 'http://x');
    const p = url.pathname.split('/').filter(Boolean);
    const terminalCall = p[0] === 'terminals' || p[0] === 'terminal-sessions';
    if (terminalCall && (req.headers['software-house-id'] !== 'innventure-epos' || req.headers['reseller-id'] !== 'innventure')) return send(403);

    if (req.method === 'POST' && p[0] === 'payment-intents' && p.length === 1) {
      const b = await body(req) as { amount: { value: number; currencyCode: string }; reference: string; metadata: Record<string, string>; captureMode?: string; autoExpireIn?: string; autoExpireAction?: string };
      if (b.captureMode === 'Manual' && (!b.autoExpireAction || !/^\d{2}\.\d{2}:\d{2}:\d{2}$/.test(b.autoExpireIn ?? '') || Number(b.autoExpireIn!.slice(0, 2)) >= 7)) return send(400, { title: 'autoExpireIn must be under 7 days' });
      const id = `pi_sandbox_${++state.seq}${Math.random().toString(36).slice(2, 10)}`;
      const i = { id, status: 'Created', amount: b.amount, reference: b.reference, metadata: b.metadata, manual: b.captureMode === 'Manual', expireIn: b.autoExpireIn, captures: [] as { id: string; amount: number; key: string }[] };
      intents.set(id, i);
      return send(200, i);
    }
    if (req.method === 'GET' && p[0] === 'payment-intents' && p.length === 2) {
      const i = intents.get(p[1]!); return i ? send(200, i) : send(404);
    }
    if (req.method === 'POST' && p[0] === 'payment-intents' && p[2] === 'refunds') {
      const b = await body(req) as { amount: number };
      if (state.refundFails) return send(400, { title: 'Refund not allowed' });
      refunds.push({ intentId: p[1]!, amount: b.amount, key: String(req.headers.idempotencykey ?? '') });
      const i = intents.get(p[1]!); if (i) i.status = 'Refunded';
      return send(200, { refundId: `rfnd_${refunds.length}` });
    }
    if (req.method === 'POST' && p[0] === 'payment-intents' && p[2] === 'amount') {
      const i = intents.get(p[1]!); if (!i) return send(404);
      const b = await body(req) as { amount: { value: number } };
      if (i.status !== 'Authorized' || state.raiseFails) return send(400, { title: 'Amount cannot be changed' });
      i.amount = { ...i.amount, value: b.amount.value };
      return send(200, i);
    }
    if (req.method === 'POST' && p[0] === 'payment-intents' && p[2] === 'captures') {
      const i = intents.get(p[1]!); if (!i) return send(404);
      const b = await body(req) as { amount: number };
      const key = String(req.headers.idempotencykey ?? '');
      const prior = i.captures!.find((c) => c.key === key && key);
      if (prior) return send(200, { captureId: prior.id, message: 'repeat' });
      if (i.status !== 'Authorized' || b.amount > i.amount.value) return send(400, { title: 'Cannot capture' });
      const c = { id: `cp_${++state.seq}`, amount: b.amount, key };
      i.captures!.push(c); i.status = 'Captured'; i.totalAmount = { value: b.amount, currencyCode: 'GBP' };
      if (state.captureHangs) { state.captureHangs = false; return; } // taken, but the reply never arrives
      return send(200, { captureId: c.id, message: 'ok' });
    }
    if (req.method === 'POST' && p[0] === 'payment-intents' && p[2] === 'reversal') {
      const i = intents.get(p[1]!); if (!i) return send(404);
      if (i.status !== 'Authorized') return send(400, { title: 'Cannot reverse' });
      i.status = 'Reversed';
      return send(200, { paymentIntentId: i.id });
    }
    if (req.method === 'GET' && p[0] === 'terminals') return send(200, terminals);
    if (req.method === 'POST' && p[0] === 'terminal-sessions' && p.length === 1) {
      const b = await body(req) as { terminalId: string; details: { sale: { paymentIntentId: string } } };
      if (!terminals.some((t) => t.id === b.terminalId)) return send(404);
      if ([...sessions.values()].some((s) => s.terminalId === b.terminalId && ['Initiated', 'SignatureVerificationRequired'].includes(s.status))) return send(409);
      const id = `ts_${++state.seq}${Math.random().toString(36).slice(2, 10)}`;
      sessions.set(id, { id, intentId: b.details.sale.paymentIntentId, terminalId: b.terminalId, status: 'Initiated', outcome: state.next, events: [] });
      return send(200, { terminalSessionId: id, status: 'InitiateRequested' });
    }
    const sess = p[0] === 'terminal-sessions' ? sessions.get(p[1] ?? '') : undefined;
    if (p[0] === 'terminal-sessions' && !sess) return send(404);
    if (sess && req.method === 'GET') {
      // The guest taps their card between the till's polls.
      if (sess.status === 'Initiated') {
        const o = sess.outcome;
        if (o === 'signature') sess.status = 'SignatureVerificationRequired';
        else if (o === 'Declined' || o === 'Canceled') sess.status = o;
        else if (o === 'lost') sess.status = 'Expired';
        else if (o === 'lostButCaptured') { capture(sess, 'Captured'); sess.status = 'Expired'; }
        else if (o === 'cardOnMachine') { if (!sess.events.length) sess.events.push('PresentCard', 'EnterPin'); }
        else if (o !== 'stayBusy') capture(sess, o);
      }
      return send(200, {
        terminalSessionId: sess.id, status: sess.status,
        notificationEvents: sess.events.map((t, n) => ({ notificationType: t, createdAt: `2026-11-30T10:00:0${n}Z` })),
      });
    }
    if (sess && req.method === 'PUT' && p[2] === 'cancel') {
      if (sess.events.length) return send(422, { title: 'Cancellation is only possible during the Initiated phase' });
      if (sess.status !== 'Captured') sess.status = 'Canceled';
      return send(200, {});
    }
    if (sess && req.method === 'PUT' && p[2] === 'signature') {
      const b = await body(req) as { accepted: boolean };
      if (b.accepted) capture(sess, 'Captured'); else sess.status = 'Canceled';
      return send(200, {});
    }
    return send(404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dojo = makeDojo({ apiKey: FAKE_KEY, softwareHouseId: 'innventure-epos', resellerId: 'innventure', baseUrl: url, version: '2026-02-27', timeoutMs: 3000 });
  return {
    url, dojo, intents, sessions, refunds, terminals,
    set next(o: Outcome) { state.next = o; },
    set refundFails(v: boolean) { state.refundFails = v; },
    set raiseFails(v: boolean) { state.raiseFails = v; },
    set captureHangs(v: boolean) { state.captureHangs = v; },
    capture: (sessionId: string) => capture(sessions.get(sessionId)!, 'Captured'),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
