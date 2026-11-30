// ESC/POS: the printer language of Epson and of the Epson-compatible printers Innventure
// uses (Aures, Bixolon, Sewoo, SNBC, Oxhoo, Partner Tech, Sam4S). Only commands common to
// all of them are used. Impact kitchen printers (Bixolon SRP-275, Epson TM-U220) also get
// red ink for notes and voids.

const ESC = 0x1b;
const GS = 0x1d;

export type Language = 'escpos' | 'escpos-impact';

// Code page 437 is the one every compatible printer supports. Map the few characters we
// need outside plain ASCII; anything else becomes '?'.
const CP437: Record<string, number> = { '£': 0x9c, 'é': 0x82, 'è': 0x8a, 'ê': 0x88, 'à': 0x85, 'ç': 0x87, 'ñ': 0xa4, '°': 0xf8, 'ü': 0x81, 'ö': 0x94, 'ä': 0x84 };
const REPLACE: Record<string, string> = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', '×': 'x', '·': '-' };

export function encode(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const c = REPLACE[ch] ?? ch;
    if (c.length > 1) { out.push(...encode(c)); continue; }
    const code = c.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) out.push(code);
    else if (CP437[c] !== undefined) out.push(CP437[c]!);
    else if (c === '\n') out.push(0x0a);
    else out.push(0x3f);
  }
  return out;
}

/** Splits text into lines no wider than `width`, breaking at spaces where possible. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (word.length > width) {
        if (line) { lines.push(line); line = ''; }
        for (let i = 0; i < word.length; i += width) lines.push(word.slice(i, i + width));
        continue;
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= width) line += ` ${word}`;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

export class Doc {
  private bytes: number[] = [ESC, 0x40, ESC, 0x74, 0x00]; // initialise; code page 437
  constructor(public readonly columns: number, public readonly language: Language) {}

  private raw(...b: number[]) { this.bytes.push(...b); return this; }
  bold(on: boolean) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  /** Double height and width. Halves the characters per line. */
  big(on: boolean) { return this.raw(GS, 0x21, on ? 0x11 : 0x00); }
  /** Taller text at normal width: easy to read without losing line length. */
  tall(on: boolean) { return this.raw(GS, 0x21, on ? 0x01 : 0x00); }
  red(on: boolean) { return this.language === 'escpos-impact' ? this.raw(ESC, 0x72, on ? 1 : 0) : this; }
  align(a: 'left' | 'centre' | 'right') { return this.raw(ESC, 0x61, a === 'left' ? 0 : a === 'centre' ? 1 : 2); }
  invert(on: boolean) { return this.language === 'escpos' ? this.raw(GS, 0x42, on ? 1 : 0) : this; }

  text(s: string, opts: { width?: number } = {}) {
    for (const l of wrap(s, opts.width ?? this.columns)) this.raw(...encode(l), 0x0a);
    return this;
  }
  /** First line starts with `prefix`; wrapped lines are indented to line up under the text. */
  hanging(prefix: string, text: string) {
    const lines = wrap(text, this.columns - prefix.length);
    lines.forEach((l, i) => this.raw(...encode((i === 0 ? prefix : ' '.repeat(prefix.length)) + l), 0x0a));
    return this;
  }
  /** Left and right text on one line, e.g. "2  Fish & Chips" ... "12:41". */
  pair(left: string, right: string, width = this.columns) {
    const space = Math.max(1, width - left.length - right.length);
    if (left.length + right.length + 1 > width) return this.text(left, { width }).text(right.padStart(width), { width });
    return this.raw(...encode(left + ' '.repeat(space) + right), 0x0a);
  }
  /**
   * A 1-bit raster image (GS v 0), centred. Supported by Epson TM-T20/T88 and the compatible
   * thermal printers; impact printers cannot print images, so it is left out on those.
   */
  image(bits: Buffer, width: number, height: number) {
    if (this.language !== 'escpos') return this;
    const bytesPerRow = width / 8;
    if (!Number.isInteger(bytesPerRow) || bits.length !== bytesPerRow * height) return this;
    this.align('centre').raw(GS, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, height & 0xff, height >> 8);
    for (const b of bits) this.bytes.push(b);
    return this.raw(0x0a).align('left');
  }
  rule(ch = '-') { return this.raw(...encode(ch.repeat(this.columns)), 0x0a); }
  feed(n = 1) { return this.raw(ESC, 0x64, n); }
  /** Feed past the cutter and partial-cut. Impact printers without cutters ignore it. */
  cut() { return this.feed(4).raw(GS, 0x56, 0x01); }
  build(): Buffer { return Buffer.from(this.bytes); }
}

/** Turns printer bytes back into readable text, for tests and the print preview. */
export function toText(buf: Buffer): string {
  const rev = new Map(Object.entries(CP437).map(([k, v]) => [v, k]));
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === ESC) {
      const n = buf[i + 1];
      i += n === 0x40 ? 1 : n === 0x64 || n === 0x45 || n === 0x61 || n === 0x74 || n === 0x72 ? 2 : 1;
    } else if (b === GS && buf[i + 1] === 0x76 && buf[i + 2] === 0x30) {
      const w = buf[i + 4]! | (buf[i + 5]! << 8);
      const h = buf[i + 6]! | (buf[i + 7]! << 8);
      out += `[image ${w * 8}x${h}]`;
      i += 7 + w * h;
    } else if (b === GS) {
      i += 2;
    } else if (b === 0x0a) out += '\n';
    else out += rev.get(b) ?? String.fromCharCode(b);
  }
  return out;
}
