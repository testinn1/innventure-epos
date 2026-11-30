#!/usr/bin/env node
// Innventure EPOS site hub. Runs on one till PC at each site. It collects this site's
// print jobs from the EPOS server and sends them to the printers on the pub's network.
// No dependencies beyond Node itself, so there is nothing extra to install or keep patched.
//
//   node hub.mjs enrol <CODE>      once, with a code from `npm run admin -- hub:create`
//   node hub.mjs                   run (install as a service so it starts with the PC)
//
// Settings: EPOS_URL (default https://epos.innventure.co.uk), EPOS_HUB_DIR (default ~/.innventure-hub)

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIPv4, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const URL_BASE = (process.env.EPOS_URL ?? 'https://epos.innventure.co.uk').replace(/\/$/, '');
const DIR = process.env.EPOS_HUB_DIR ?? join(homedir(), '.innventure-hub');
const TOKEN_FILE = join(DIR, 'device-token');
const PRINT_TIMEOUT_MS = 8000;

// The device secret must never travel unencrypted, except to a server on this machine.
const u = new URL(URL_BASE);
if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) {
  console.error('EPOS_URL must use https');
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Only printers on the local network (or this PC), only on printer ports. Checked here as
 *  well as on the server, so even a compromised server cannot use the hub to reach elsewhere. */
export function allowedTarget(host, port) {
  if (!isIPv4(host) || !Number.isInteger(port) || port < 9100 || port > 9109) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

async function api(method, path, body) {
  const token = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : '';
  const res = await fetch(URL_BASE + path, {
    method,
    headers: { 'x-device-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

export function sendToPrinter(host, port, bytes) {
  return new Promise((resolve, reject) => {
    const sock = new Socket();
    const fail = (msg) => { sock.destroy(); reject(new Error(msg)); };
    sock.setTimeout(PRINT_TIMEOUT_MS, () => fail('Printer did not respond'));
    sock.once('error', (e) => fail(e.code === 'ECONNREFUSED' ? 'Printer refused the connection' : e.code === 'EHOSTUNREACH' ? 'Printer not found on the network' : e.message));
    sock.connect(port, host, () => sock.end(bytes, () => resolve()));
  });
}

async function enrol(code) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const r = await api('POST', '/v1/devices/enrol', { code });
  if (r.kind !== 'hub') { console.error('That code is not for a hub'); process.exit(1); }
  writeFileSync(TOKEN_FILE, r.deviceToken, { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  log(`Enrolled as "${r.name}". Start the hub with: node hub.mjs`);
}

async function run() {
  if (!existsSync(TOKEN_FILE)) { console.error('Not enrolled. Run: node hub.mjs enrol <CODE>'); process.exit(1); }
  log(`Hub running, server ${URL_BASE}`);
  let backoff = 1000;
  for (;;) {
    let jobs;
    try {
      ({ jobs } = await api('GET', '/v1/hub/jobs'));
      backoff = 1000;
    } catch (e) {
      if (e.status === 401) { console.error('This hub has been removed or revoked. Enrol again.'); process.exit(1); }
      log('Cannot reach server:', e.message);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30000);
      continue;
    }
    // Different printers print at the same time; one printer's jobs go in order.
    const byPrinter = new Map();
    for (const j of jobs) byPrinter.set(`${j.host}:${j.port}`, [...(byPrinter.get(`${j.host}:${j.port}`) ?? []), j]);
    await Promise.all([...byPrinter.values()].map(async (list) => {
      for (const j of list) {
        let ok = false; let error;
        if (!allowedTarget(j.host, j.port)) error = 'Printer address is not on the local network';
        else {
          try { await sendToPrinter(j.host, j.port, Buffer.from(j.body, 'base64')); ok = true; }
          catch (e) { error = e.message; }
        }
        log(ok ? `Printed job ${j.id} on ${j.printer}` : `Job ${j.id} on ${j.printer} failed: ${error}`);
        await api('POST', `/v1/hub/jobs/${j.id}/result`, ok ? { ok } : { ok, error: String(error).slice(0, 200) }).catch((e) => log('Could not report result:', e.message));
      }
    }));
  }
}

const [cmd, arg] = process.argv.slice(2);
if (import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === 'enrol' && arg) await enrol(arg.toUpperCase());
  else if (!cmd) await run();
  else { console.error('Usage: node hub.mjs [enrol <CODE>]'); process.exit(1); }
}
