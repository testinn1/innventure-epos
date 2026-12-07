// Kitchen and bar tickets. Written so a chef can read them at arm's length: table and
// course in large type, quantities first, notes and voids impossible to miss.
import { Doc, type Language } from './escpos.js';

/** How each way of paying is named on receipts and reports. */
export const tenderName = (t: string) => ({ card: 'Card', card_manual: 'Card (offline)', cash: 'Cash', giftcard: 'Gift card', prepaid: 'Leat prepaid', elsewhere: 'Paid elsewhere', room: 'Charged to room' } as Record<string, string>)[t] ?? t;

export interface TicketLine { qty: number; name: string; note: string | null; course: string; called: boolean; mods?: string[]; allergens?: string[]; seat?: number | null }
export interface TicketInfo {
  table: string; server: string; at: Date; station: string; allergies?: string[];
  language: Language; columns: number;
}

const LABEL: Record<string, string> = { drinks: 'DRINKS', none: 'OTHER', small: 'SMALL PLATES', large: 'LARGE PLATES', dessert: 'DESSERTS' };
const ORDER = ['drinks', 'none', 'small', 'large', 'dessert'];
const time = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

function header(d: Doc, title: string, info: TicketInfo) {
  d.align('centre').big(true).bold(true).text(info.table, { width: Math.floor(info.columns / 2) }).big(false)
    .text(title).bold(false).align('left')
    .pair(info.server, `${info.station.toUpperCase()}  ${time(info.at)}`).rule('=');
  // A guest's allergy goes at the top, in red where the printer can, so it cannot be missed.
  if (info.allergies?.length) {
    d.red(true).bold(true).tall(true).hanging('ALLERGY: ', info.allergies.join(', ').toUpperCase()).tall(false).bold(false).red(false).rule('=');
  }
}

function items(d: Doc, lines: TicketLine[]) {
  for (const l of lines) {
    d.tall(true).bold(true).hanging(`${String(l.qty).padStart(2)}  `, l.name).tall(false).bold(false);
    if (l.seat) d.hanging('    ', `Seat ${l.seat}`);
    for (const m of l.mods ?? []) d.bold(true).hanging('    ', `+ ${m}`).bold(false);
    if (l.allergens?.length) d.red(true).bold(true).hanging('    ', `!! ${l.allergens.join(', ').toUpperCase()} !!`).bold(false).red(false);
    if (l.note) d.red(true).bold(true).hanging('    ', `** ${l.note.toUpperCase()} **`).bold(false).red(false);
  }
}

/** The whole check: called courses to cook, held courses listed so the kitchen can plan. */
export function sendTicket(info: TicketInfo, lines: TicketLine[]): Buffer {
  const d = new Doc(info.columns, info.language);
  header(d, 'NEW ORDER', info);
  for (const course of ORDER) {
    const group = lines.filter((l) => l.course === course);
    if (!group.length) continue;
    const held = group.every((l) => !l.called);
    d.bold(true).text(held ? `-- ${LABEL[course]}: HELD --` : `>> ${LABEL[course]} <<`).bold(false);
    items(d, group);
    d.feed(1);
  }
  return d.rule('=').cut().build();
}

/** "Away" call for a held course. */
export function awayTicket(info: TicketInfo, course: string, lines: TicketLine[]): Buffer {
  const d = new Doc(info.columns, info.language);
  header(d, 'COURSE AWAY', info);
  d.align('centre').big(true).bold(true).text(`AWAY`).big(false).text(LABEL[course] ?? course.toUpperCase()).bold(false).align('left').feed(1);
  items(d, lines);
  return d.rule('=').cut().build();
}

/** A void after the kitchen has the item: printed in red where the printer can. */
export function voidTicket(info: TicketInfo, line: TicketLine, reason: string): Buffer {
  const d = new Doc(info.columns, info.language);
  header(d, 'VOID', info);
  d.red(true).align('centre').big(true).bold(true).text('*** VOID ***', { width: Math.floor(info.columns / 2) }).big(false)
    .align('left').tall(true).hanging(`${String(line.qty).padStart(2)}  `, line.name).tall(false).bold(false)
    .text(`Reason: ${reason}`).red(false);
  return d.rule('=').cut().build();
}

export function testTicket(info: TicketInfo, printerName: string): Buffer {
  const d = new Doc(info.columns, info.language);
  d.align('centre').big(true).bold(true).text('TEST', { width: Math.floor(info.columns / 2) }).big(false).bold(false)
    .text(printerName).text(`${info.station.toUpperCase()} - ${info.columns} columns`).align('left').rule()
    .text('Normal text, £9.95').bold(true).text('Bold text').bold(false).red(true).text('Red text (impact printers)').red(false)
    .text('1234567890'.repeat(Math.ceil(info.columns / 10)).slice(0, info.columns));
  return d.rule().cut().build();
}

// ------------------------------------------------------------------ receipts

const gbp = (p: number) => `${p < 0 ? '-' : ''}£${(Math.abs(p) / 100).toFixed(2)}`;
const dateTime = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export interface ReceiptSite {
  name: string; legal_name: string | null; address: string | null; phone: string | null; vat_number: string | null; receipt_footer: string | null;
  logo_bitmap?: Buffer | null; logo_width?: number | null; logo_height?: number | null;
}
/** total_pence is the price shown; net_pence (after discounts) is what VAT is worked out on. */
export interface ReceiptLine { qty: number; name: string; total_pence: number; net_pence?: number; vat_code: string; vat_rate_bp: number }
export interface ReceiptData {
  site: ReceiptSite; table: string; server: string; at: Date; final: boolean; orderRef: string; training?: boolean;
  lines: ReceiptLine[]; discounts?: { name: string; pence: number }[]; itemsPence: number; servicePence: number; serviceBp: number; totalPence: number;
  payments: { tender: string; amount_pence: number; change_pence: number }[];
  /** Bills charged to this room (their VAT is on their own receipts). */
  roomCharges?: { label: string; pence: number }[];
  /** This bill was charged to a room. */
  chargedToRoom?: string | null;
  language: Language; columns: number;
}

/** VAT per rate, worked out on the total at each rate (the same way as the Z read). */
export function vatSummary(lines: ReceiptLine[]) {
  const by = new Map<string, { code: string; rate_bp: number; gross: number }>();
  for (const l of lines) {
    const k = `${l.vat_code}:${l.vat_rate_bp}`;
    const v = by.get(k) ?? { code: l.vat_code, rate_bp: l.vat_rate_bp, gross: 0 };
    v.gross += l.net_pence ?? l.total_pence;
    by.set(k, v);
  }
  return [...by.values()].sort((a, b) => b.rate_bp - a.rate_bp).map((v) => {
    const vat = Math.round(v.gross * v.rate_bp / (10000 + v.rate_bp));
    return { ...v, vat, net: v.gross - vat };
  });
}

const rateLabel = (code: string, bp: number) => code === 'NA' ? 'No VAT' : `${(bp / 100).toFixed(bp % 100 ? 1 : 0)}%`;

/** A bill before paying, or a VAT receipt once paid. */
export function receiptTicket(r: ReceiptData): Buffer {
  const d = new Doc(r.columns, r.language);
  const w = r.columns;
  const logo = r.site.logo_bitmap && r.site.logo_width && r.site.logo_height && r.language === 'escpos';
  if (r.training) d.align('centre').big(true).bold(true).text('TRAINING', { width: Math.floor(w / 2) }).big(false).text('Not a real sale - not a receipt').bold(false).rule('=');
  if (logo) d.image(r.site.logo_bitmap!, r.site.logo_width!, r.site.logo_height!);
  d.align('centre').bold(true);
  if (logo) d.text(r.site.name); else d.big(true).text(r.site.name, { width: Math.floor(w / 2) }).big(false);
  d.bold(false);
  if (r.site.legal_name && r.site.legal_name !== r.site.name) d.text(r.site.legal_name);
  if (r.site.address) d.text(r.site.address);
  if (r.site.phone) d.text(`Tel ${r.site.phone}`);
  if (r.final && r.site.vat_number) d.text(`VAT No. ${r.site.vat_number}`);
  d.align('left').rule().pair(r.table, dateTime(r.at)).pair(`Served by ${r.server}`, r.orderRef).rule();

  // Codes against each line show its VAT rate, as the summary below explains.
  const summary = vatSummary(r.lines);
  const letter = new Map(summary.map((v, i) => [`${v.code}:${v.rate_bp}`, String.fromCharCode(65 + i)]));
  for (const l of r.lines) {
    const right = `${gbp(l.total_pence)} ${letter.get(`${l.vat_code}:${l.vat_rate_bp}`)}`;
    const left = `${l.qty} ${l.name}`;
    if (left.length + right.length + 1 <= w) d.pair(left, right);
    else d.hanging(`${l.qty} `, l.name).pair('', right);
  }
  d.rule().pair('Items', gbp(r.itemsPence));
  for (const x of r.discounts ?? []) d.pair(x.name, `-${gbp(x.pence)}`);
  if (r.servicePence > 0) d.pair(`Service charge ${r.serviceBp / 100}% (optional)`, gbp(r.servicePence));
  if (r.roomCharges?.length) {
    d.rule().text('Charged to the room');
    for (const x of r.roomCharges) d.pair(x.label, gbp(x.pence));
  }
  d.bold(true).tall(true).pair(r.final ? 'TOTAL PAID' : 'TOTAL TO PAY', gbp(r.totalPence)).tall(false).bold(false);
  for (const p of r.payments) {
    d.pair(tenderName(p.tender), gbp(p.amount_pence + p.change_pence));
    if (p.change_pence > 0) d.pair('Change', gbp(p.change_pence));
  }
  d.rule().text('VAT summary');
  for (const v of summary) {
    d.pair(`${letter.get(`${v.code}:${v.rate_bp}`)} ${rateLabel(v.code, v.rate_bp)} on ${gbp(v.gross)}`, `VAT ${gbp(v.vat)}`);
  }
  if (r.servicePence > 0) d.text('Service charge is optional and has no VAT.');
  if (r.roomCharges?.length) d.text('Bills charged to the room show their VAT on their own receipts.');
  if (r.chargedToRoom) d.feed(1).text(`Charged to Room ${r.chargedToRoom}, signed by the guest.`);
  if (!r.final || r.training) d.feed(1).align('centre').bold(true).text(r.training ? 'TRAINING - NOT A RECEIPT' : 'This is not a VAT receipt').bold(false).align('left');
  if (r.site.receipt_footer) d.feed(1).align('centre').text(r.site.receipt_footer).align('left');
  return d.cut().build();
}

// ------------------------------------------------------------------ X and Z reads

interface Totals {
  from: string; to: string; bills: number; items_pence: number; service_pence: number; total_pence: number;
  by_course: { course: string; qty: number; pence: number }[]; by_category: { category: string; qty: number; pence: number }[];
  vat: { code: string; rate_bp: number; gross_pence: number; vat_pence: number; net_pence: number }[];
  payments: { tender: string; count: number; pence: number }[]; cash_pence: number;
  refunds?: { tender: string; count: number; pence: number }[]; refunds_pence?: number; gratuity_pence?: number;
  discounts?: { name: string; count: number }[]; discounts_pence?: number;
  float_pence?: number; lifts_pence?: number; lifts_count?: number; paid_outs_pence?: number; paid_outs?: { reason: string; pence: number }[];
  voids: { count: number; pence: number }; service_removed: number; no_sales: number; open_bills: number;
}
export interface ReadData {
  site: string; kind: 'X' | 'Z'; number?: number; by: string; at: Date; totals: Totals;
  cash?: { expected: number; counted: number; variance: number; reason: string | null; floatLeft?: number; toBank?: number };
  language: Language; columns: number;
}

export function readTicket(r: ReadData): Buffer {
  const d = new Doc(r.columns, r.language);
  const t = r.totals;
  const from = dateTime(new Date(t.from));
  d.align('centre').big(true).bold(true).text(r.kind === 'Z' ? `Z READ ${r.number}` : 'X READ', { width: Math.floor(r.columns / 2) })
    .big(false).text(r.site).bold(false).text(`${from} to ${dateTime(new Date(t.to))}`).align('left')
    .pair(`By ${r.by}`, dateTime(r.at)).rule('=');
  d.bold(true).pair('Total takings', gbp(t.total_pence)).bold(false)
    .pair('  Items', gbp(t.items_pence)).pair('  Discounts', `-${gbp(t.discounts_pence ?? 0)}`).pair('  Service charge', gbp(t.service_pence))
    .pair('Bills', String(t.bills)).pair('Average bill', t.bills ? gbp(Math.round(t.total_pence / t.bills)) : gbp(0)).rule();
  d.bold(true).text('Payments').bold(false);
  for (const p of t.payments) d.pair(`  ${tenderName(p.tender)} (${p.count})`, gbp(p.pence));
  for (const p of t.refunds ?? []) d.pair(`  Refunds ${tenderName(p.tender).toLowerCase()} (${p.count})`, `-${gbp(p.pence)}`);
  if (t.refunds_pence) d.bold(true).pair('Net takings', gbp(t.total_pence - t.refunds_pence)).bold(false);
  if (t.gratuity_pence) d.pair('  Card tips (not takings)', gbp(t.gratuity_pence));
  if (t.float_pence) d.pair('  Float in', gbp(t.float_pence));
  if (t.lifts_pence) d.pair(`  Cash lifts (${t.lifts_count ?? ''})`, `-${gbp(t.lifts_pence)}`);
  for (const p of t.paid_outs ?? []) d.pair(`  Paid out: ${p.reason}`, `-${gbp(p.pence)}`);
  d.pair('  Cash expected in drawer', gbp(t.cash_pence));
  d.rule().bold(true).text('VAT').bold(false);
  for (const v of t.vat) d.pair(`  ${rateLabel(v.code, v.rate_bp)} on ${gbp(v.gross_pence)}`, gbp(v.vat_pence));
  d.pair('  Net of VAT', gbp(t.vat.reduce((s, v) => s + v.net_pence, 0))).rule();
  d.bold(true).text('Sales by course').bold(false);
  for (const c of t.by_course) d.pair(`  ${(LABEL[c.course] ?? c.course).toLowerCase().replace(/^./, (x) => x.toUpperCase())} (${c.qty})`, gbp(c.pence));
  d.rule().bold(true).text('Sales by category').bold(false);
  for (const c of t.by_category) d.pair(`  ${c.category} (${c.qty})`, gbp(c.pence));
  d.rule().bold(true).text('Controls').bold(false)
    .pair('  Voids', `${t.voids.count}  ${gbp(t.voids.pence)}`)
    .pair('  Service charge removed', String(t.service_removed))
    .pair('  No sales', String(t.no_sales));
  for (const x of t.discounts ?? []) d.pair(`  ${x.name}`, String(x.count));
  if (r.kind === 'X' && t.open_bills) d.pair('  Open bills now', String(t.open_bills));
  if (r.cash) {
    d.rule('=').bold(true).text('Cash').bold(false)
      .pair('  Cash expected', gbp(r.cash.expected)).pair('  Cash counted', gbp(r.cash.counted))
      .bold(true).pair('  Difference', gbp(r.cash.variance)).bold(false);
    if (r.cash.reason) d.hanging('  Reason: ', r.cash.reason);
    if (r.cash.floatLeft !== undefined && r.cash.toBank !== undefined) {
      d.rule().bold(true).pair('Leave in drawer (float)', gbp(r.cash.floatLeft)).pair('Bank', gbp(r.cash.toBank)).bold(false);
    }
  }
  return d.rule('=').cut().build();
}

// ------------------------------------------------------------------ cash slips

/** A slip for the cash bag (lift) or the receipt pot (paid out), with a line to sign. */
export function cashSlip(s: {
  site: string; kind: 'float' | 'lift' | 'paid_out'; amountPence: number; reason: string | null;
  by: string; approvedBy: string | null; at: Date; ref: string; language: Language; columns: number;
}): Buffer {
  const d = new Doc(s.columns, s.language);
  const title = s.kind === 'lift' ? 'CASH LIFT' : s.kind === 'paid_out' ? 'PAID OUT' : 'FLOAT IN';
  d.align('centre').big(true).bold(true).text(title, { width: Math.floor(s.columns / 2) }).big(false).text(s.site).bold(false).align('left').rule();
  d.bold(true).tall(true).pair('Amount', gbp(s.amountPence)).tall(false).bold(false);
  if (s.reason) d.pair('For', s.reason);
  d.pair('By', s.by);
  if (s.approvedBy) d.pair('Approved by', s.approvedBy);
  d.pair(dateTime(s.at), s.ref).rule().feed(2).text('Signed ______________________').feed(1);
  if (s.kind === 'lift') d.text('Counted again in the office ______');
  return d.cut().build();
}
