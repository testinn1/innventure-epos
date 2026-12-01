/**
 * Barcodes the tills can scan.
 *
 * Avery Berkel scale labels (the Cheesemonger): EAN-13 of "20", the 5-digit PLU, the weight
 * in grams (5 digits) and a check digit. 2052920001160 is PLU 52920 (Baron Bigod), 116 g. The
 * scale uses the same PLUs as the tills. Packaged items with their own barcode (which may also
 * start with 20, e.g. a boxed cheese) are matched on their barcode first.
 */
export type Scan =
  | { kind: 'weighed'; plu: number; grams: number; code: string }
  | { kind: 'item'; code: string };

export function ean13Ok(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  const d = [...code].map(Number);
  const sum = d.slice(0, 12).reduce((s, x, i) => s + x * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === d[12];
}

export function readBarcode(raw: string): Scan | { error: string } {
  const code = raw.trim();
  if (!/^\d{8,14}$/.test(code)) return { error: 'That is not a barcode the till can read' };
  if (code.length === 13 && !ean13Ok(code)) return { error: 'The barcode did not scan cleanly. Scan it again' };
  if (code.length === 13 && code.startsWith('20')) {
    const plu = Number(code.slice(2, 7));
    const grams = Number(code.slice(7, 12));
    return { kind: 'weighed', plu, grams, code };
  }
  return { kind: 'item', code };
}
