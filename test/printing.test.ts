// Printing: what the tickets say, who gets them, and that the hub cannot be misused.
import { createServer } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { addPrinter } from '../src/admin.js';
import { toText } from '../src/print/escpos.js';
import { sendTicket } from '../src/print/tickets.js';
import { getApp, hubDevice, key, owner, pool, screen, till } from './helpers.js';
// @ts-expect-error plain JavaScript module
import { allowedTarget, sendToPrinter } from '../hub/hub.mjs';

const COKE = 221413;
const FISH = 237713;
const BROWNIE = 234513;
const SITE = 'OCB';

afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
  await owner.end();
});

await addPrinter(owner as never, SITE, 'Kitchen', 'kitchen', '192.168.1.50', 'escpos-impact', 40, 'Bixolon SRP-275III');
await addPrinter(owner as never, SITE, 'Bar', 'bar', '192.168.1.51', 'escpos', 48, 'Epson TM-T20III');

type Till = Awaited<ReturnType<typeof till>>;
type Hub = Awaited<ReturnType<typeof hubDevice>>;
async function table(t: Till, items: [number, number, string?][]) {
  const o = (await t.call('POST', '/v1/orders', { orderType: 'table', tableLabel: String(Math.floor(Math.random() * 900) + 100) })).json();
  let last = o;
  for (const [plu, qty, note] of items) {
    last = (await t.call('POST', `/v1/orders/${o.id}/lines`, { idempotencyKey: key(), plu, qty, ...(note ? { note } : {}) })).json();
  }
  return last;
}
async function drain(h: Hub) {
  const jobs = (await h.call('GET', '/v1/hub/jobs?wait=0')).json().jobs as { id: number; host: string; printer: string; body: string }[];
  for (const j of jobs) await h.call('POST', `/v1/hub/jobs/${j.id}/result`, { ok: true });
  return jobs.map((j) => ({ ...j, text: toText(Buffer.from(j.body, 'base64')) }));
}

describe('tickets', () => {
  it('lays out a readable kitchen ticket with notes, held courses and £', () => {
    const buf = sendTicket({ table: 'Table 12', server: 'Sam', at: new Date('2026-11-30T12:41:00Z'), station: 'kitchen', language: 'escpos-impact', columns: 40 }, [
      { qty: 2, name: 'Tempura Fish & Chips', note: 'Sauce on the side', course: 'large', called: true },
      { qty: 1, name: 'Chocolate Fudge Brownie £', note: null, course: 'dessert', called: false },
    ]);
    const text = toText(buf);
    expect(text).toContain('Table 12');
    expect(text).toContain('>> LARGE PLATES <<');
    expect(text).toContain(' 2  Tempura Fish & Chips');
    expect(text).toContain('** SAUCE ON THE SIDE **');
    expect(text).toContain('-- DESSERTS: HELD --');
    expect(text).toContain('£');
    expect(buf.includes(Buffer.from([0x1b, 0x72, 0x01]))).toBe(true); // red ink on the impact printer
    expect(text.split('\n').every((l) => l.length <= 40)).toBe(true);
  });
});

describe('printing through the hub', () => {
  it('sends food to the kitchen printer and drinks to the bar printer', async () => {
    const t = await till(SITE);
    const hub = await hubDevice(SITE);
    await drain(hub);
    const o = await table(t, [[COKE, 2], [FISH, 1, 'No peas'], [BROWNIE, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/send`);
    const jobs = await drain(hub);
    const kitchen = jobs.find((j) => j.printer === 'Kitchen')!;
    const bar = jobs.find((j) => j.printer === 'Bar')!;
    expect(kitchen.host).toBe('192.168.1.50');
    expect(kitchen.text).toContain('Tempura Fish & Chips');
    expect(kitchen.text).toContain('** NO PEAS **');
    expect(kitchen.text).toContain('DESSERTS: HELD');
    expect(kitchen.text).not.toContain('Coca Cola');
    expect(bar.text).toContain('Icon Coca Cola');
    expect(bar.text).not.toContain('Fish');

    await t.call('POST', `/v1/orders/${o.id}/away`, {});
    const away = await drain(hub);
    expect(away).toHaveLength(1);
    expect(away[0]!.text).toContain('AWAY');
    expect(away[0]!.text).toContain('Chocolate Fudge Brownie');
  });

  it('prints a void only when the kitchen already had the item', async () => {
    const t = await till(SITE, 'manager');
    const hub = await hubDevice(SITE);
    const o = await table(t, [[FISH, 1], [BROWNIE, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/lines/${o.lines[1].id}/void`, { reason: 'Rung in twice' });
    await t.call('POST', `/v1/orders/${o.id}/send`);
    await drain(hub);
    await t.call('POST', `/v1/orders/${o.id}/lines/${o.lines[0].id}/void`, { reason: 'Guest left' });
    const jobs = await drain(hub);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.text).toContain('*** VOID ***');
    expect(jobs[0]!.text).toContain('Reason: Guest left');
  });

  it('retries a failed print, then marks it failed and warns the tills', async () => {
    const t = await till(SITE);
    const hub = await hubDevice(SITE);
    await drain(hub);
    const o = await table(t, [[FISH, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/send`);
    for (let i = 0; i < 8; i++) {
      const jobs = (await hub.call('GET', '/v1/hub/jobs?wait=0')).json().jobs;
      expect(jobs).toHaveLength(1);
      await hub.call('POST', `/v1/hub/jobs/${jobs[0].id}/result`, { ok: false, error: 'Printer refused the connection' });
      // Not retried straight away...
      expect((await hub.call('GET', '/v1/hub/jobs?wait=0')).json().jobs).toHaveLength(0);
      // ...but once the wait has passed.
      await owner.query(`update print_job set claimed_until = now() - interval '1 second' where id = $1 and status = 'claimed'`, [jobs[0].id]);
    }
    const status = (await t.call('GET', '/v1/printers/status')).json();
    const kitchen = status.printers.find((p: { name: string }) => p.name === 'Kitchen');
    expect(kitchen.failed_last_hour).toBeGreaterThanOrEqual(1);
    expect(kitchen.last_error).toBe('Printer refused the connection');
    expect(status.hubSecondsSinceSeen).toBeLessThan(5);
  });

  it('only gives a hub its own site’s jobs, and only hubs get jobs', async () => {
    const t = await till(SITE);
    await drain(await hubDevice(SITE));
    const o = await table(t, [[FISH, 1]]);
    await t.call('POST', `/v1/orders/${o.id}/send`);
    // A hub at another site gets nothing.
    const elsewhere = await hubDevice('CHEESE');
    expect((await elsewhere.call('GET', '/v1/hub/jobs?wait=1')).json().jobs).toHaveLength(0);
    expect((await t.call('GET', '/v1/hub/jobs')).statusCode).toBe(403);
    expect((await (await screen(SITE)).call('GET', '/v1/hub/jobs')).statusCode).toBe(403);
    const hub = await hubDevice(SITE);
    expect((await hub.call('POST', '/v1/orders', { orderType: 'bar' })).statusCode).toBe(403);
    expect((await hub.call('POST', '/v1/auth/pin', { pin: '123456' })).statusCode).toBe(403);
    expect((await drain(hub))).toHaveLength(1);
  });

  it('refuses printer addresses outside the pub network', async () => {
    await expect(addPrinter(owner as never, SITE, 'Bad', 'kitchen', '8.8.8.8', 'escpos', 48, null)).rejects.toThrow(/check/);
    await expect(owner.query(`insert into printer (site_id, name, station, host, port) values (7, 'Bad2', 'bar', '192.168.1.9', 22)`))
      .rejects.toThrow(/check/);
    expect(allowedTarget('192.168.1.50', 9100)).toBe(true);
    expect(allowedTarget('10.0.0.5', 9101)).toBe(true);
    expect(allowedTarget('8.8.8.8', 9100)).toBe(false);
    expect(allowedTarget('192.168.1.50', 22)).toBe(false);
    expect(allowedTarget('epos.example.com', 9100)).toBe(false);
  });

  it('the hub delivers the exact bytes to a network printer', async () => {
    const received: Buffer[] = [];
    const printer = createServer((sock) => sock.on('data', (d: Buffer) => received.push(d)));
    await new Promise<void>((r) => printer.listen(9107, '127.0.0.1', () => r()));
    const bytes = sendTicket({ table: 'Table 3', server: 'Sam', at: new Date(), station: 'kitchen', language: 'escpos', columns: 48 },
      [{ qty: 1, name: 'Tempura Fish & Chips', note: null, course: 'large', called: true }]);
    await sendToPrinter('127.0.0.1', 9107, bytes);
    await new Promise((r) => setTimeout(r, 100));
    printer.close();
    expect(Buffer.concat(received).equals(bytes)).toBe(true);
    await expect(sendToPrinter('127.0.0.1', 9108, bytes)).rejects.toThrow('Printer refused the connection');
  });
});
