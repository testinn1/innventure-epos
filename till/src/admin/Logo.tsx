import { useEffect, useRef, useState } from 'react';
import { adminCall, type Site } from './api';
import { useAction } from './shared';

const WIDTHS = [{ label: 'Small', dots: 256 }, { label: 'Medium', dots: 384 }, { label: 'Large', dots: 512 }];
const MAX_HEIGHT = 400;

interface Bitmap { width: number; height: number; bits: Uint8Array }

/**
 * Turns a picture into the black-and-white dots a receipt printer prints (1 bit per dot,
 * 8 dots per byte, black = 1). Done here in the browser so the server never opens images.
 */
async function toBitmap(file: File, targetWidth: number, threshold: number, dither: boolean): Promise<Bitmap> {
  const img = await createImageBitmap(file);
  // Trim plain white (or clear) borders so they do not waste paper.
  const src = new OffscreenCanvas(img.width, img.height);
  const sctx = src.getContext('2d')!;
  sctx.fillStyle = '#fff'; sctx.fillRect(0, 0, img.width, img.height); // transparent areas print white
  sctx.drawImage(img, 0, 0);
  const all = sctx.getImageData(0, 0, img.width, img.height).data;
  let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const o = (y * img.width + x) * 4;
    if (all[o]! < 235 || all[o + 1]! < 235 || all[o + 2]! < 235) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) throw new Error('blank');
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  let width = Math.min(targetWidth, Math.max(8, Math.floor(cw / 8) * 8));
  let height = Math.round((ch * width) / cw);
  if (height > MAX_HEIGHT) { width = Math.max(8, Math.floor((width * MAX_HEIGHT) / height / 8) * 8); height = Math.round((ch * width) / cw); }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height);
  ctx.drawImage(src, x0, y0, cw, ch, 0, 0, width, height);
  const px = ctx.getImageData(0, 0, width, height).data;
  const grey = new Float32Array(width * height);
  for (let i = 0; i < grey.length; i++) grey[i] = 0.299 * px[i * 4]! + 0.587 * px[i * 4 + 1]! + 0.114 * px[i * 4 + 2]!;
  const bits = new Uint8Array((width / 8) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const black = grey[i]! < threshold;
      if (black) bits[y * (width / 8) + (x >> 3)]! |= 0x80 >> (x & 7);
      if (dither) { // Floyd-Steinberg: spread the rounding error, better for photos and shading
        const err = grey[i]! - (black ? 0 : 255);
        if (x + 1 < width) grey[i + 1]! += (err * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) grey[i + width - 1]! += (err * 3) / 16;
          grey[i + width]! += (err * 5) / 16;
          if (x + 1 < width) grey[i + width + 1]! += err / 16;
        }
      }
    }
  }
  return { width, height, bits };
}

function Preview({ bitmap }: { bitmap: Bitmap }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current; if (!c) return;
    c.width = bitmap.width; c.height = bitmap.height;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(bitmap.width, bitmap.height);
    for (let y = 0; y < bitmap.height; y++) for (let x = 0; x < bitmap.width; x++) {
      const on = bitmap.bits[y * (bitmap.width / 8) + (x >> 3)]! & (0x80 >> (x & 7));
      const o = (y * bitmap.width + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = on ? 20 : 255; img.data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }, [bitmap]);
  // Shown at the size it prints: 80mm paper is 576 dots across.
  return <div className="bo-receipt-paper"><canvas ref={ref} style={{ width: `${(bitmap.width / 576) * 100}%` }} /></div>;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function LogoEditor({ site, onChanged, onSignedOut }: { site: Site; onChanged: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [file, setFile] = useState<File | null>(null);
  const [width, setWidth] = useState(384);
  const [threshold, setThreshold] = useState(140);
  const [dither, setDither] = useState(false);
  const [bitmap, setBitmap] = useState<Bitmap | null>(null);
  const current = site.logo && site.logo_width && site.logo_height ? { width: site.logo_width, height: site.logo_height, bits: fromB64(site.logo) } : null;

  useEffect(() => {
    if (!file) return;
    toBitmap(file, width, threshold, dither).then(setBitmap)
      .catch((e) => act.setError(e instanceof Error && e.message === 'blank' ? 'That picture is blank' : 'That file could not be read as a picture'));
  }, [file, width, threshold, dither]);

  return (
    <div className="bo-logo">
      <h3>Logo at the top of receipts</h3>
      <p className="bo-muted">Receipt printers print in black only. Upload a PNG or JPG; a logo on a white or clear background works best. Kitchen impact printers do not print logos.</p>
      {act.error && <div className="bo-error">{act.error}</div>}
      {!bitmap && current && (<><div className="bo-muted small">Current logo</div><Preview bitmap={current} /></>)}
      <label className="bo-file"><input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => {
        const f = e.target.files?.[0];
        if (f && f.size > 5 * 1024 * 1024) { act.setError('Choose a picture under 5 MB'); return; }
        act.setError(null); setFile(f ?? null);
      }} />{file ? file.name : current ? 'Choose a new picture' : 'Choose a picture'}</label>
      {bitmap && (<>
        <div className="bo-muted small">How it will print</div>
        <Preview bitmap={bitmap} />
        <div className="bo-logo-controls">
          <label>Size<select value={width} onChange={(e) => setWidth(Number(e.target.value))}>
            {WIDTHS.map((w) => <option key={w.dots} value={w.dots}>{w.label}</option>)}</select></label>
          <label>Darkness<input type="range" min={60} max={220} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} /></label>
          <label className="check"><input type="checkbox" checked={dither} onChange={(e) => setDither(e.target.checked)} />Shading (for photos)</label>
        </div>
      </>)}
      <div className="bo-actions">
        {current && <button type="button" className="bo-btn danger" disabled={act.busy} onClick={() => act.run(async () => {
          await adminCall('POST', `/sites/${site.code}/logo`, { remove: true }); setFile(null); setBitmap(null); onChanged();
        })}>Remove logo</button>}
        {bitmap && <button type="button" className="bo-btn primary" disabled={act.busy} onClick={() => act.run(async () => {
          await adminCall('POST', `/sites/${site.code}/logo`, { width: bitmap.width, height: bitmap.height, bitmap: b64(bitmap.bits) });
          setFile(null); setBitmap(null); onChanged();
        })}>Save logo</button>}
      </div>
    </div>
  );
}
