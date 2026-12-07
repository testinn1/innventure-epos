// Reads a transactions export from the Dojo portal (CSV). Dojo's column names have changed over
// time and differ by account, so columns are found by what they are called rather than where
// they are. Rows that are not completed sales or refunds (declined, cancelled) are left out.
import { parseCsv } from './csv.js';

export interface DojoRow { at: Date; amountPence: number; last4: string | null; reference: string | null; terminal: string | null; kind: 'sale' | 'refund' }
export interface DojoParse { rows: DojoRow[]; skipped: number; columns: Record<string, string | null> }

const find = (headers: string[], ...want: RegExp[]) => {
  for (const w of want) { const h = headers.find((x) => w.test(x)); if (h) return h; }
  return null;
};

/** £12.50, 12.50, -12.50, (12.50), 1,234.50 or pence as 1250 when the column says pence. */
function pence(v: string, inPence: boolean): number | null {
  const neg = /^\s*\(.*\)\s*$/.test(v) || /^\s*-/.test(v);
  const clean = v.replace(/[£$€,\s()+-]/g, '').replace(/GBP/i, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const n = inPence ? Number(clean) : Math.round(Number(clean) * 100);
  return neg ? -n : n;
}

/** ISO, 07/12/2026 14:05[:09] (UK day first) or 2026-12-07 14:05. Times without a zone are UK time. */
export function ukTime(v: string): Date | null {
  const s = v.trim();
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s) && !Number.isNaN(Date.parse(s))) return new Date(s);
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
  let y: number, mo: number, d: number, h: number, mi: number, se: number;
  if (m) { d = +m[1]!; mo = +m[2]!; y = +m[3]!; if (y < 100) y += 2000; h = +m[4]!; mi = +m[5]!; se = +(m[6] ?? 0); }
  else {
    m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
    if (!m) return null;
    y = +m[1]!; mo = +m[2]!; d = +m[3]!; h = +m[4]!; mi = +m[5]!; se = +(m[6] ?? 0);
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  // UK local time to UTC: try both offsets and keep the one that reads back the same in London.
  for (const off of [0, 1]) {
    const t = new Date(Date.UTC(y, mo - 1, d, h - off, mi, se));
    const back = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(t);
    if (Number(back) === h) return t;
  }
  return new Date(Date.UTC(y, mo - 1, d, h, mi, se));
}

export function parseDojoCsv(text: string): DojoParse {
  const raw = parseCsv(text);
  const headers = raw.length ? Object.keys(raw[0]!) : [];
  const lower = headers.map((h) => h.toLowerCase());
  const col = (...w: RegExp[]) => { const h = find(lower, ...w); return h ? headers[lower.indexOf(h)]! : null; };
  const date = col(/^(transaction )?date ?(and|&) ?time$/, /date.?time/, /^created/, /transaction date/, /^date$/);
  const time = col(/^time$/, /transaction time/);
  const amount = col(/^(transaction )?amount( \(gbp\)| £)?$/, /total amount/, /^value$/, /amount/);
  const card = col(/last ?4/, /card number/, /masked/, /\bpan\b/, /^card$/);
  const ref = col(/auth(ori[sz]ation)? ?code/, /receipt/, /transaction id/, /^reference$/, /reference/, /^id$/);
  const terminal = col(/\btid\b/, /terminal/, /device/);
  const type = col(/^(transaction )?type$/, /type/);
  const status = col(/^status$/, /result/, /outcome/);
  const columns = { date, time, amount, card, reference: ref, terminal, type, status };
  if (!date || !amount) return { rows: [], skipped: raw.length, columns };
  const inPence = /pence/i.test(amount);
  const rows: DojoRow[] = [];
  let skipped = 0;
  for (const r of raw) {
    const st = status ? (r[status] ?? '').toLowerCase() : '';
    if (st && /declin|fail|cancel|void|revers|expired|error/.test(st)) { skipped++; continue; }
    const at = ukTime(time ? `${r[date] ?? ''} ${r[time] ?? ''}` : r[date] ?? '');
    const p = pence(r[amount] ?? '', inPence);
    if (!at || p === null || p === 0) { skipped++; continue; }
    const ty = type ? (r[type] ?? '').toLowerCase() : '';
    const kind = /refund/.test(ty) || p < 0 ? 'refund' : 'sale';
    if (ty && !/sale|purchase|payment|refund|capture/.test(ty)) { skipped++; continue; }
    const digits = card ? (r[card] ?? '').replace(/\D/g, '') : '';
    rows.push({
      at, amountPence: Math.abs(p), kind,
      last4: digits.length >= 4 ? digits.slice(-4) : null,
      reference: ref ? (r[ref] ?? '').trim().slice(0, 60) || null : null,
      terminal: terminal ? (r[terminal] ?? '').trim().slice(0, 60) || null : null,
    });
  }
  return { rows, skipped, columns };
}
