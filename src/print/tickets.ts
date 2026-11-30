// Kitchen and bar tickets. Written so a chef can read them at arm's length: table and
// course in large type, quantities first, notes and voids impossible to miss.
import { Doc, type Language } from './escpos.js';

export interface TicketLine { qty: number; name: string; note: string | null; course: string; called: boolean }
export interface TicketInfo {
  table: string; server: string; at: Date; station: string;
  language: Language; columns: number;
}

const LABEL: Record<string, string> = { drinks: 'DRINKS', none: 'OTHER', small: 'SMALL PLATES', large: 'LARGE PLATES', dessert: 'DESSERTS' };
const ORDER = ['drinks', 'none', 'small', 'large', 'dessert'];
const time = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

function header(d: Doc, title: string, info: TicketInfo) {
  d.align('centre').big(true).bold(true).text(info.table, { width: Math.floor(info.columns / 2) }).big(false)
    .text(title).bold(false).align('left')
    .pair(info.server, `${info.station.toUpperCase()}  ${time(info.at)}`).rule('=');
}

function items(d: Doc, lines: TicketLine[]) {
  for (const l of lines) {
    d.tall(true).bold(true).hanging(`${String(l.qty).padStart(2)}  `, l.name).tall(false).bold(false);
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
