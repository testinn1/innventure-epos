// Building a till layout from a printed menu: reading the text, and matching it to products.
import { describe, expect, it } from 'vitest';
import { matchMenu, parseMenu, similarity, splitLine } from '../src/menus/menu-import.js';

describe('reading a menu', () => {
  it('splits names from one or more prices', () => {
    expect(splitLine('Eton Mess £8.95')).toEqual({ name: 'Eton Mess', prices: [895] });
    expect(splitLine('House Red  6.50 | 8.95 | 24')).toEqual({ name: 'House Red', prices: [650, 895, 2400] });
    expect(splitLine('Coke 330ml')).toEqual({ name: 'Coke 330ml', prices: [] });
    expect(splitLine('Sirloin ........ 26.95')).toEqual({ name: 'Sirloin', prices: [2695] });
    expect(splitLine('Fish of the day 2026')).toEqual({ name: 'Fish of the day 2026', prices: [] });
  });

  it('finds sections, items, prices on their own line, and drops descriptions', () => {
    const s = parseMenu([
      'Welcome to the Rusty Gun', 'Wings 7.00', 'STARTERS', 'Soup of the Day 6.50', 'Served with crusty bread.',
      'Chicken Wings', '£8.50', 'Mains:', 'Fish & Chips (GF) 16.95', 'Beer battered haddock, chips, peas and tartare sauce',
      'Add bacon +2', 'desserts', 'Eton Mess 8.95',
    ].join('\n'));
    expect(s.map((x) => x.name)).toEqual(['Menu', 'STARTERS', 'Mains', 'desserts']);
    expect(s[0]!.lines.map((l) => l.name)).toEqual(['Wings']);
    const t = s.slice(1);
    expect(t.map((x) => x.name)).toEqual(['STARTERS', 'Mains', 'desserts']);
    expect(t[0]!.lines.map((l) => [l.name, l.prices])).toEqual([['Soup of the Day', [650]], ['Chicken Wings', [850]]]);
    expect(t[1]!.lines.map((l) => l.name)).toEqual(['Fish & Chips (GF)', 'Beer battered haddock, chips, peas and tartare sauce', 'Add bacon']);
    expect(t[1]!.lines[2]!.extra).toBe(true);
  });

  it('scores names that mean the same thing as alike', () => {
    expect(similarity('Espresso Martini', 'CKC Espresso Martini')).toBeGreaterThanOrEqual(0.78);
    expect(similarity('8oz Sirloin Steak', 'Sirloin Steak 8oz')).toBe(1);
    expect(similarity('Fish & Chips (GF)', 'Fish and Chip')).toBe(1);
    expect(similarity('Espresso Martini', 'Negroni')).toBeLessThan(0.3);
  });

  it('matches to products, keeps sizes together, and drops descriptions that match nothing', () => {
    const products = [
      { plu: 1, name: 'Fish & Chips', pricePence: 1695, group: 'Fish & Chips', category: 'Mains' },
      { plu: 2, name: 'Guinness Pint', pricePence: 600, group: 'Guinness', category: 'Draught' },
      { plu: 3, name: 'Guinness Half', pricePence: 310, group: 'Guinness', category: 'Draught' },
    ];
    const m = matchMenu(parseMenu('MAINS\nFish & Chips 16.95\nBeer battered haddock, chips, peas\nUnicorn Pie 14.00\nDRAUGHT\nGuinness 3.10 6.00'), products);
    expect(m[0]!.items.map((i) => [i.name, i.status, i.match?.plu ?? null])).toEqual([['Fish & Chips', 'matched', 1], ['Unicorn Pie', 'missing', null]]);
    expect([2, 3]).toContain(m[1]!.items[0]!.match!.plu);
    expect(m[1]!.items[0]!.alternatives.map((a) => a.plu)).not.toContain(3);
  });

  it('takes FOOD and DRINKS headings as the top level, not as pages', () => {
    const s = parseMenu('FOOD\nSTARTERS\nSoup 6.50\nMAINS\nPie 14.00\nDRINKS\nRED WINE\nMerlot 7.00\nRooms\nDouble room 120.00');
    expect(s.map((x) => [x.name, x.group])).toEqual([['STARTERS', 'Food'], ['MAINS', 'Food'], ['RED WINE', 'Drink'], ['Accommodation', 'Accommodation']]);
  });

  it('ignores lines too long to be a menu item', () => {
    expect(parseMenu(`MAINS\n${'x'.repeat(300)} 9.95`)).toEqual([]);
  });
});
