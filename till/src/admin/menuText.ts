// Turns a menu file into plain text, in the browser. The server only ever receives the text,
// so a bad or booby-trapped file never reaches it. PDF (with real text in it), Word (.docx) and
// plain text are read; a photo or a scanned PDF has no text to read.

export const MAX_FILE_BYTES = 15 * 1024 * 1024;

export async function readMenuFile(file: File): Promise<string> {
  if (file.size > MAX_FILE_BYTES) throw new Error('That file is over 15 MB. Save a smaller copy of the menu.');
  const name = file.name.toLowerCase();
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;   // %PDF
  const isZip = head[0] === 0x50 && head[1] === 0x4b;                                            // PK
  let text: string;
  if (isPdf) text = await pdfText(file);
  else if (isZip && name.endsWith('.docx')) text = await docxText(file);
  else if (/\.(txt|csv|md)$/.test(name) || file.type.startsWith('text/')) text = await file.text();
  else if (file.type.startsWith('image/')) throw new Error('A photo has no text to read. Save the menu as a PDF from the design file, or paste the menu text in the box.');
  else throw new Error('Use a PDF, a Word (.docx) file or a text file, or paste the menu text in the box.');
  text = text.replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  if (text.replace(/\s/g, '').length < 10) throw new Error('No text found in that file. It may be a scan or a picture: save it as a PDF from the design file, or paste the menu text in the box.');
  return text.slice(0, 100_000);
}

interface Piece { x: number; y: number; w: number; h: number; s: string }

async function pdfText(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  // No WebAssembly and no fonts: only the text is needed, and the page's security policy allows neither.
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), disableFontFace: true, useWasm: false, useSystemFonts: false });
  const doc = await task.promise;
  try {
    const out: string[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, 20); n++) {
      const page = await doc.getPage(n);
      const width = page.getViewport({ scale: 1 }).width;
      const items = (await page.getTextContent()).items as { str?: string; transform?: number[]; width?: number; height?: number }[];
      const pieces: Piece[] = items.filter((i) => i.str && i.str.trim() && i.transform)
        .map((i) => ({ x: i.transform![4]!, y: i.transform![5]!, w: i.width ?? 0, h: Math.abs(i.height || i.transform![3]!) || 10, s: i.str! }));
      out.push(pageLines(pieces, width).join('\n'));
    }
    return out.join('\n');
  } finally { await task.destroy(); }
}

/**
 * Rebuilds lines from positioned text. Pieces at the same height form a line, left to right.
 * A wide gap followed by words (not a price) means a second column; columns are read one after another.
 */
export function pageLines(pieces: Piece[], pageWidth: number): string[] {
  const rows: Piece[][] = [];
  for (const p of [...pieces].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((r) => Math.abs(r[0]!.y - p.y) <= Math.max(2, r[0]!.h * 0.4));
    if (row) row.push(p); else rows.push([p]);
  }
  rows.sort((a, b) => b[0]!.y - a[0]!.y);
  type Seg = { x: number; y: number; text: string };
  const segs: Seg[] = [];
  const splits: number[] = [];
  for (const r of rows) {
    r.sort((a, b) => a.x - b.x);
    let cur: Seg | null = null; let end = 0;
    for (const p of r) {
      const gap = p.x - end;
      const startsWords = /^[A-Za-z]/.test(p.s.trim());
      if (cur && gap > Math.max(p.h * 2, pageWidth * 0.04) && startsWords) { splits.push(p.x); segs.push(cur); cur = null; }
      if (!cur) cur = { x: p.x, y: p.y, text: p.s };
      else cur.text += (gap > p.h * 0.15 && !cur.text.endsWith(' ') && !p.s.startsWith(' ') ? ' ' : '') + p.s;
      end = p.x + p.w;
    }
    if (cur) segs.push(cur);
  }
  if (!splits.length) return segs.map((s) => s.text.trim());
  // Column edges: where second-column text starts (grouped when close together).
  const edges: number[] = [];
  for (const x of splits.sort((a, b) => a - b)) if (!edges.length || x - edges[edges.length - 1]! > pageWidth * 0.1) edges.push(x - pageWidth * 0.02);
  const col = (s: Seg) => edges.filter((e) => s.x >= e).length;
  return segs.map((s, i) => ({ s, i, c: col(s) })).sort((a, b) => a.c - b.c || a.i - b.i).map((x) => x.s.text.trim());
}

// ---- Word: a .docx is a zip; the text is in word/document.xml.

async function docxText(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const xml = await unzipEntry(buf, 'word/document.xml');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('That Word file could not be read.');
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const lines: string[] = [];
  for (const p of Array.from(doc.getElementsByTagNameNS(W, 'p'))) {
    let s = '';
    for (const n of Array.from(p.getElementsByTagNameNS(W, '*'))) {
      if (n.localName === 't') s += n.textContent ?? '';
      else if (n.localName === 'tab') s += '  ';
      else if (n.localName === 'br' || n.localName === 'cr') { lines.push(s); s = ''; }
    }
    lines.push(s);
  }
  return lines.join('\n');
}

async function unzipEntry(buf: Uint8Array, want: string): Promise<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('That Word file could not be read.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  for (let k = 0; k < count && p + 46 <= buf.length; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name !== want) continue;
    if (usize > 20 * 1024 * 1024) throw new Error('That Word file is too large to read.');
    const lstart = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = buf.subarray(lstart, lstart + size);
    if (method === 0) return new TextDecoder().decode(data);
    if (method !== 8) throw new Error('That Word file could not be read.');
    const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).text();
  }
  throw new Error('That file is not a Word document.');
}
