#!/usr/bin/env node
// Innventure EPOS site hub. Runs on one till PC at each site. It collects this site's
// print jobs from the EPOS server and sends them to the printers on the pub's network.
// No dependencies beyond Node itself, so there is nothing extra to install or keep patched.
//
//   node cli.mjs enrol <CODE>      once, with a code from `npm run admin -- hub:create`
//   node cli.mjs                   run (on Windows the installer sets this up to start with the PC)
//
// Settings, in order of preference: --dir <folder>, EPOS_HUB_DIR, or the default folder
// (Windows: %ProgramData%\Innventure Hub; elsewhere ~/.innventure-hub). The server address
// comes from EPOS_URL or from config.json in that folder.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isIPv4, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PRINT_TIMEOUT_MS = 8000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

let DIR = '';
let TOKEN_FILE = '';
let URL_BASE = '';
let LOG_FILE = null;

export function configure(argv = process.argv.slice(2), env = process.env) {
  const i = argv.indexOf('--dir');
  DIR = (i >= 0 ? argv[i + 1] : undefined) ?? env.EPOS_HUB_DIR
    ?? (process.platform === 'win32' ? join(env.ProgramData ?? 'C:\\ProgramData', 'Innventure Hub') : join(homedir(), '.innventure-hub'));
  TOKEN_FILE = join(DIR, 'device-token');
  const cfgFile = join(DIR, 'config.json');
  const fileCfg = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
  URL_BASE = String(env.EPOS_URL ?? fileCfg.url ?? '').replace(/\/$/, '');
  if (!URL_BASE) throw new Error(`No server address. Set EPOS_URL or put {"url": "..."} in ${cfgFile}`);
  // The device secret must never travel unencrypted, except to a server on this machine.
  const u = new URL(URL_BASE);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('The server address must use https');
  LOG_FILE = argv.includes('--log') ? join(DIR, 'hub.log') : null;
  return { dir: DIR, url: URL_BASE };
}

function log(...a) {
  const line = [new Date().toISOString(), ...a].join(' ');
  console.log(line);
  if (!LOG_FILE) return;
  try {
    // Keep the log small: one 5 MB file plus one previous.
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX_BYTES) renameSync(LOG_FILE, `${LOG_FILE}.1`);
    appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging must never stop printing */ }
}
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

export async function enrol(code) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const r = await api('POST', '/v1/devices/enrol', { code });
  if (r.kind !== 'hub') { console.error('That code is not for a hub'); process.exit(1); }
  writeFileSync(TOKEN_FILE, r.deviceToken, { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  log(`Enrolled as "${r.name}".`);
}

export async function run() {
  if (!existsSync(TOKEN_FILE)) { console.error('Not enrolled. Run: node cli.mjs enrol <CODE>'); process.exit(1); }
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

