// A site server's Dojo, Leat and email receipts go through the cloud, which holds the keys and
// only lets each site act on its own card machines, payments, Leat shop and bills.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cfg, fakeDojo, getApp, hubDevice, key, linkCardMachine, owner, pool, till, useDeps } from './helpers.js';
import { startFakeLeat } from './fake-leat.js';
import { makeCloudDojo, makeCloudLeat, makeCloudMailer } from '../src/sync/cloud-clients.js';
import { makeLink } from '../src/sync/link.js';
import type { Config } from '../src/config.js';
import { HttpError } from '../src/lib/errors.js';
import { LeatError } from '../src/integrations/leat.js';

const fake = await startFakeLeat();
const mail: { to: string; subject: string; text: string }[] = [];
useDeps({ leat: fake.leat, mailer: { async send(to, subject, text) { mail.push({ to, subject, text }); } } });
afterAll(async () => { await fake.close(); await fakeDojo.close(); await pool.end(); await owner.end(); });

beforeAll(async () => {
  await owner.query(`update site set leat_shop_uuid = $1 where code = 'RUSTY'`, [fake.shop.uuid]);
});

/** fetch, but answered by the cloud app in this process. */
const viaApp: typeof fetch = async (input, init) => {
  const app = await getApp();
  const u = new URL(String(input));
  const r = await app.inject({ method: (init?.method ?? 'GET') as 'POST', url: u.pathname, headers: init?.headers as Record<string, string>, payload: init?.body as string });
  return new Response(r.body, { status: r.statusCode });
};
const down: typeof fetch = async () => { throw new TypeError('fetch failed'); };
const siteCfg = (token: string) => ({ ...cfg, EPOS_MODE: 'site', CLOUD_URL: 'http://cloud.test', CLOUD_DEVICE_TOKEN: token }) as Config;

describe('Dojo through the cloud', () => {
  it('only reaches this site\'s own card machines and payments, and tags each payment with the site', async () => {
    const rusty = await hubDevice('RUSTY');
    const welly = await hubDevice('WELLY');
    const t = await till('RUSTY');
    await linkCardMachine(t.dev.id, 'tm_rusty_bar_1');
    const link = makeLink(true);
    const d = makeCloudDojo(siteCfg(rusty.token), link, viaApp);
    const intent = await d.createIntent({ amountPence: 1250, reference: 'RUSTY-1', metadata: { site: 'WELLY', attemptId: 'a1' } });
    expect(link.online()).toBe(true);
    expect(intent.amount.value).toBe(1250);
    expect(intent.metadata).toMatchObject({ site: 'RUSTY', attemptId: 'a1' });        // the cloud sets the site, not the caller
    expect((await d.terminals()).map((x) => x.id)).toEqual(['tm_rusty_bar_1']);          // bar 2 is on no Rusty till
    await expect(d.startSession('tm_rusty_bar_2', intent.id)).rejects.toMatchObject({ status: 403 });
    fakeDojo.next = 'Captured';
    const s = await d.startSession('tm_rusty_bar_1', intent.id);
    expect((await d.getSession(s.id)).status).toBeTruthy();
    expect((await d.getIntent(intent.id)).id).toBe(intent.id);

    // Another site's server can do nothing with it.
    const w = makeCloudDojo(siteCfg(welly.token), makeLink(true), viaApp);
    await expect(w.getIntent(intent.id)).rejects.toMatchObject({ status: 404 });
    await expect(w.refund(intent.id, 100, key(), 'x')).rejects.toMatchObject({ status: 404 });
    await expect(w.getSession(s.id)).rejects.toMatchObject({ status: 404 });
    await expect(w.cancelSession(s.id)).rejects.toMatchObject({ status: 404 });
    // Nor can a till pretend to be a site server.
    const asTill = await (await getApp()).inject({ method: 'POST', url: '/v1/proxy/dojo', headers: { 'x-device-token': t.dev.token }, payload: { op: 'terminals', args: [] } });
    expect(asTill.statusCode).toBe(403);
  });

  it('says plainly when the internet is down, and notes it', async () => {
    const rusty = await hubDevice('RUSTY');
    const link = makeLink(true);
    link.ok();
    const d = makeCloudDojo(siteCfg(rusty.token), link, down);
    const e = await d.terminals().catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ status: 503, code: 'offline' });
  });
});

describe('Leat through the cloud', () => {
  it('works for this site\'s own shop only, and passes Leat\'s answers back as they are', async () => {
    const rusty = await hubDevice('RUSTY');
    const l = makeCloudLeat(siteCfg(rusty.token), makeLink(true), viaApp);
    const c = fake.contact({ email: 'jo@example.com', prepaid: 2000 });
    expect((await l.findContactByEmail('jo@example.com'))?.uuid).toBe(c.uuid);
    expect(await l.findContactByEmail('nobody@example.com')).toBeNull();
    const tx = await l.prepaidTransaction(c.uuid, fake.shop.uuid, -500);
    expect(typeof tx).toBe('string');
    expect(fake.contacts.get(c.uuid)!.prepaid).toBe(1500);
    // Another shop: refused by the cloud before Leat is asked.
    await expect(l.prepaidTransaction(c.uuid, key(), -100)).rejects.toMatchObject({ status: 403 });
    // Leat's own refusal comes back as a Leat error.
    const e = await l.prepaidTransaction(c.uuid, fake.shop.uuid, -99_999).catch((x) => x);
    expect(e).toBeInstanceOf(LeatError);
    await expect(l.shops()).rejects.toBeInstanceOf(LeatError);
    // Reversing a reception the cloud did not make for this site: refused.
    await expect(l.reverseCreditReception(key())).rejects.toMatchObject({ status: 404 });
  });
});

describe('email receipts through the cloud', () => {
  it('sends the cloud\'s own receipt for this site\'s closed bills only', async () => {
    const rusty = await hubDevice('RUSTY');
    const welly = await hubDevice('WELLY');
    const t = await till('RUSTY');
    const o = (await t.call('POST', '/v1/orders', { orderType: 'bar' })).json();
    const cur = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu: 221413, qty: 1 })).json();
    let pushed = 0;
    const m = makeCloudMailer(siteCfg(rusty.token), makeLink(true), async () => { pushed++; }, viaApp);
    await expect(m.sendReceipt!(o.id, 'guest@example.com')).rejects.toMatchObject({ status: 409 });   // still open
    await t.call('POST', `/v1/orders/${o.id}/payments`, { idempotencyKey: key(), tender: 'cash', amountPence: cur.due_pence });
    await t.call('POST', `/v1/orders/${o.id}/close`);
    await m.sendReceipt!(o.id, 'guest@example.com');
    expect(pushed).toBe(2);
    expect(mail.at(-1)).toMatchObject({ to: 'guest@example.com' });
    expect(mail.at(-1)!.text).toMatch(/Rusty/i);
    const w = makeCloudMailer(siteCfg(welly.token), makeLink(true), async () => {}, viaApp);
    await expect(w.sendReceipt!(o.id, 'x@example.com')).rejects.toMatchObject({ status: 404 });
    await expect(m.send('x@example.com', 'Hi', 'spam', '<b>spam</b>')).rejects.toBeInstanceOf(HttpError);
  });
});
