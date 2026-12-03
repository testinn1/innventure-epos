// Reads the text of a printed menu (food or drinks) into sections and items, and matches
// each item to a product a site sells. Pure functions: no database, no files. The menu file
// itself is read in the browser, so the server only ever sees plain text.

export interface MenuLine { text: string; name: string; prices: number[]; extra: boolean }
export interface MenuSection { name: string; group: string | null; lines: MenuLine[] }
export interface Candidate { plu: number; name: string; pricePence: number; group: string; category: string | null }
export interface Match { plu: number; name: string; pricePence: number; score: number }
export interface MatchedItem {
  text: string; name: string; pricePence: number | null; extra: boolean;
  status: 'matched' | 'guess' | 'missing';
  match: Match | null; alternatives: Match[];
}
export interface MatchedSection { name: string; group: string | null; items: MatchedItem[] }

export const MAX_MENU_CHARS = 100_000;
const MATCH = 0.78;   // at or above: matched
const GUESS = 0.5;    // at or above: a guess to confirm
const LOOSE = 0.9;    // a line with no price must match this well to count (otherwise it's a description)

const SECTION_WORDS = new Set([
  'starters', 'starter', 'small plates', 'nibbles', 'nibbles and sharers', 'sharers', 'sharing', 'to share', 'mains', 'main courses', 'main',
  'grill', 'from the grill', 'steaks', 'burgers', 'pies', 'salads', 'sandwiches', 'sandwiches and wraps', 'wraps', 'pizzas', 'pizza',
  'pasta', 'fish', 'classics', 'pub classics', 'sides', 'side orders', 'extras', 'desserts', 'puddings', 'dessert', 'pudding', 'cheese',
  'kids', 'kids menu', 'childrens menu', 'little ones', 'sunday roast', 'sunday roasts', 'roasts', 'breakfast', 'brunch', 'lunch',
  'specials', 'vegan', 'vegetarian', 'draught', 'draught beer', 'draught beers', 'on tap', 'lager', 'lagers', 'ale', 'ales', 'cask',
  'cask ales', 'cider', 'ciders', 'bottles', 'bottled beer', 'bottled beers', 'cans', 'wine', 'wines', 'red', 'red wine', 'red wines',
  'white', 'white wine', 'white wines', 'rose', 'rose wine', 'sparkling', 'champagne', 'fizz', 'champagne and sparkling', 'spirits',
  'gin', 'gins', 'vodka', 'rum', 'rums', 'whisky', 'whiskies', 'whiskey', 'brandy', 'liqueurs', 'cocktails', 'mocktails',
  'soft drinks', 'softs', 'mixers', 'hot drinks', 'coffee', 'coffees', 'tea', 'teas', 'low and no', 'alcohol free', 'no and low',
  'fish and chips', 'sauces', 'drinks', 'aperitifs', 'digestifs', 'ports', 'port', 'sherry', 'dessert wine',
]);
// Headings that name a whole part of the menu, not a page: they set the till's top level.
const TOP: Record<string, string> = {
  food: 'Food', 'food menu': 'Food', drinks: 'Drink', drink: 'Drink', 'drinks menu': 'Drink', bar: 'Drink',
  rooms: 'Accommodation', accommodation: 'Accommodation', retail: 'Retail', shop: 'Retail', deli: 'Retail', 'to take home': 'Retail',
};
const STOP = new Set(['the', 'a', 'an', 'and', 'with', 'of', 'in', 'on', 'our', 'served', 'v', 'vg', 've', 'gf', 'gfa', 'df', 'dfa', 'vgo', 'vo', 'n', 'pb', 'vga']);

/** Lower case, no accents or punctuation, "&" as "and". */
export function norm(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokens(s: string): string[] {
  return norm(s).split(' ').filter((t) => t && !STOP.has(t)).map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}

// A price: £14.95, 14.95, 14, 6.5. Bare whole numbers count only up to 99 (so "330ml" or a year don't).
const PRICE = /^£?(\d{1,4})(?:[.,](\d{1,2}))?$/;
function asPence(tok: string): number | null {
  const m = PRICE.exec(tok);
  if (!m) return null;
  const pounds = Number(m[1]);
  if (m[2] === undefined && !tok.startsWith('£') && pounds > 99) return null;
  const p = pounds * 100 + (m[2] === undefined ? 0 : Number(m[2].padEnd(2, '0')));
  return p > 0 && p <= 1_000_000 ? p : null;
}

/** Splits one line into its name and the prices at its end ("House Red 6.50 | 8.95 | 24" → three prices). */
export function splitLine(raw: string): { name: string; prices: number[] } {
  const parts = raw.replace(/[|•·/–—]+/g, ' ').replace(/\.{2,}/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const prices: number[] = [];
  while (parts.length) {
    const p = asPence(parts[parts.length - 1]!.replace(/^\+/, ''));
    if (p === null) break;
    prices.unshift(p);
    parts.pop();
  }
  return { name: parts.join(' ').replace(/[\s:,-]+$/, '').trim(), prices };
}

function looksLikeHeading(name: string): boolean {
  const n = norm(name);
  if (!n || n.length > 30 || n.split(' ').length > 4) return false;
  if (SECTION_WORDS.has(n)) return true;
  const letters = name.replace(/[^A-Za-z]/g, '');
  return letters.length >= 3 && letters === letters.toUpperCase() || /:\s*$/.test(name);
}

/**
 * Menu text → sections in printed order. Lines with prices are items; a price on a line of its own
 * belongs to the line above; short lines with no price are kept as possible items (the matcher decides);
 * anything else (descriptions, allergen notes) is dropped later if it doesn't match a product well.
 */
export function parseMenu(text: string): MenuSection[] {
  const sections: MenuSection[] = [];
  let cur: MenuSection | null = null;
  let group: string | null = null;
  const lines = text.slice(0, MAX_MENU_CHARS).split(/\r?\n/).map((l) => l.replace(/\t/g, ' ').trim()).filter(Boolean);
  for (const raw of lines) {
    if (raw.length > 200) continue;
    const { name, prices } = splitLine(raw);
    if (!name && prices.length) {                 // a price on its own line
      const last = cur?.lines[cur.lines.length - 1];
      if (last && !last.prices.length) last.prices = prices;
      continue;
    }
    if (!name || !/[a-z]/i.test(name)) continue;
    if (!prices.length && TOP[norm(name)]) { group = TOP[norm(name)]!; cur = null; continue; }
    if (!prices.length && looksLikeHeading(name)) {
      cur = { name: name.replace(/:\s*$/, '').trim(), group, lines: [] };
      sections.push(cur);
      continue;
    }
    if (!prices.length && (name.split(' ').length > 8 || /[.!?]$/.test(name))) continue;   // a description
    if (!cur && !prices.length) continue;                                                   // a title or welcome line above the first section
    if (!cur) { cur = { name: group ?? 'Menu', group, lines: [] }; sections.push(cur); }
    cur.lines.push({ text: raw, name, prices, extra: /^(add|extra|\+)\b/i.test(name) || raw.startsWith('+') });
  }
  return sections.filter((s) => s.lines.length);
}

function trigrams(s: string): Set<string> {
  const t = ` ${s} `;
  const out = new Set<string>();
  for (let i = 0; i < t.length - 2; i++) out.add(t.slice(i, i + 3));
  return out;
}

function close(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  // one edit apart
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** How alike a menu name and a product name are, 0 to 1. */
export function similarity(menuName: string, productName: string): number {
  const a = tokens(menuName), b = tokens(productName);
  if (!a.length || !b.length) return 0;
  const used = new Set<number>();
  let common = 0;
  for (const x of a) {
    const k = b.findIndex((y, i) => !used.has(i) && close(x, y));
    if (k >= 0) { used.add(k); common++; }
  }
  const dice = (2 * common) / (a.length + b.length);
  const ta = trigrams(a.join(' ')), tb = trigrams(b.join(' '));
  let inter = 0;
  for (const g of ta) if (tb.has(g)) inter++;
  const tri = inter / (ta.size + tb.size - inter);
  return Math.max(dice, tri);
}

/** Groups a site's products so sizes of one drink ("Guinness Pint", "Guinness Half") count as one item. */
export function groupCandidates(products: Candidate[]): Map<string, Candidate[]> {
  const g = new Map<string, Candidate[]>();
  for (const p of products) g.set(p.group, [...(g.get(p.group) ?? []), p]);
  return g;
}

export function matchMenu(sections: MenuSection[], products: Candidate[]): MatchedSection[] {
  const groups = [...groupCandidates(products).values()];
  return sections.map((s) => ({
    name: s.name.slice(0, 20),
    group: s.group,
    items: s.lines.flatMap((l): MatchedItem[] => {
      const price = l.prices[0] ?? null;
      const scored = groups.map((members) => {
        const pick = members.find((m) => l.prices.includes(m.pricePence)) ?? members[0]!;
        let score = Math.max(...members.map((m) => similarity(l.name, m.name)), similarity(l.name, members[0]!.group));
        if (l.prices.some((p) => members.some((m) => m.pricePence === p))) score = Math.min(1, score + 0.08);
        return { plu: pick.plu, name: pick.name, pricePence: pick.pricePence, score: Math.round(score * 100) / 100 };
      }).filter((x) => x.score >= 0.3).sort((x, y) => y.score - x.score || x.name.localeCompare(y.name)).slice(0, 4);
      const best = scored[0] ?? null;
      if (!l.prices.length && (!best || best.score < LOOSE)) return [];      // a description or note, not an item
      const status = best && best.score >= MATCH ? 'matched' : best && best.score >= GUESS ? 'guess' : 'missing';
      return [{
        text: l.text.slice(0, 200), name: l.name.slice(0, 80), pricePence: price, extra: l.extra, status,
        match: status === 'missing' ? null : best, alternatives: scored.slice(status === 'missing' ? 0 : 1),
      }];
    }),
  })).filter((s) => s.items.length);
}
