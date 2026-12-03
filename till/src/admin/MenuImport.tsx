import { useState } from 'react';
import { adminCall, pounds, toPence } from './api';
import { Modal, useAction } from './shared';
import { readMenuFile } from './menuText';

interface Match { plu: number; name: string; pricePence: number; score: number }
interface Item { text: string; name: string; pricePence: number | null; extra: boolean; status: 'matched' | 'guess' | 'missing'; match: Match | null; alternatives: Match[] }
interface Section { name: string; group: string | null; items: Item[] }
interface Row extends Item { use: boolean; pick: Match | null }
interface Sec { name: string; top: string; use: boolean; rows: Row[] }
interface Found { plu: number; name: string; category: string | null; master_price_pence: number; active: boolean }

const rowClass = (r: Row) => (!r.pick ? 'missing' : r.pick === r.match && r.status === 'guess' ? 'guess' : 'matched');

const guessTop = (name: string) => (/room|accommodation|b ?& ?b|bed/i.test(name) ? 'Accommodation' : /retail|shop|deli|take home|merch/i.test(name) ? 'Retail' : DRINK_WORDS.test(name) ? 'Drink' : 'Food');

const COLOURS = ['#e8a640', '#c0392b', '#2e86de', '#27ae60', '#8e44ad', '#16a085', '#d35400', '#7f8c8d'];
const DRINK_WORDS = /\b(draught|lagers?|ales?|ciders?|bottles?|bottled|beers?|wines?|red|white|rose|rosé|sparkling|champagne|fizz|spirits?|gins?|vodkas?|rums?|whiske?y|whiskies|brandy|liqueurs?|cocktails?|mocktails?|softs?|mixers?|coffees?|teas?|hot drinks|port|sherry|drinks?|on tap|cask|aperitifs?|digestifs?)\b/i;

/**
 * Builds a till layout from a printed menu: read the file (in the browser), match each item to
 * what the site sells, review, then save as an ordinary layout. Prices and products are not changed,
 * except that a missing item can be added as a new product from here.
 */
export function MenuImport({ sites, onMade, onBack, onSignedOut, into }: {
  sites: { code: string; name: string }[]; onMade: (id: number) => void; onBack: () => void; onSignedOut: () => void;
  into?: { id: number; name: string };   // fill this layout (its pages are replaced) instead of making a new one
}) {
  const act = useAction(onSignedOut);
  const [site, setSite] = useState(sites[0]?.code ?? '');
  const [name, setName] = useState(into?.name ?? '');
  const [text, setText] = useState('');
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [secs, setSecs] = useState<Sec[] | null>(null);
  const [grid, setGrid] = useState({ cols: 5, rows: 5 });
  const [adding, setAdding] = useState<{ s: number; r: number } | null>(null);
  const [choosing, setChoosing] = useState<{ s: number; r: number } | null>(null);

  const onFile = (f: File | undefined) => {
    if (!f) return;
    setFileNote(null);
    act.run(async () => {
      const t = await readMenuFile(f);
      setText(t);
      if (!name) setName(f.name.replace(/\.[^.]+$/, '').slice(0, 40));
      setFileNote(`Read ${f.name}: ${t.split('\n').length} lines. Check the text below, then press Match.`);
    });
  };

  const match = () => act.run(async () => {
    const r = await adminCall<{ sections: Section[]; products: number }>('POST', '/layouts/menu-match', { site, text });
    if (!r.sections.length) throw new Error('No menu items found in that text. Each item needs its own line, ideally with its price.');
    setSecs(r.sections.map((s) => ({
      name: s.name, top: s.group ?? guessTop(s.name), use: true,
      rows: s.items.map((i) => ({ ...i, use: !i.extra && i.status !== 'missing', pick: i.match })),
    })));
  });

  const setRow = (s: number, r: number, fn: (x: Row) => Row) =>
    setSecs((xs) => xs && xs.map((sec, i) => (i !== s ? sec : { ...sec, rows: sec.rows.map((row, j) => (j === r ? fn(row) : row)) })));

  const pages = () => {
    const per = grid.cols * grid.rows;
    const out: { name: string; section: string; colour: string; buttons: { pos: number; plu: number; label: null; colour: null }[] }[] = [];
    const order = ['Food', 'Drink', 'Accommodation', 'Retail'];
    (secs ?? []).map((s, si) => ({ s, si })).filter(({ s }) => s.use).sort((a, b) => order.indexOf(a.s.top) - order.indexOf(b.s.top) || a.si - b.si).forEach(({ s, si }) => {
      const plus: number[] = [];
      for (const r of s.rows) if (r.use && r.pick && !plus.includes(r.pick.plu)) plus.push(r.pick.plu);
      for (let start = 0; start < plus.length; start += per) {
        const base = (s.name.trim() || 'Page').slice(0, start ? 17 : 20);
        out.push({ name: start ? `${base} ${start / per + 1}` : base, section: s.top.trim() || 'Food', colour: COLOURS[si % COLOURS.length]!,
          buttons: plus.slice(start, start + per).map((plu, pos) => ({ pos, plu, label: null, colour: null })) });
      }
    });
    return out;
  };

  const build = () => act.run(async () => {
    const ps = pages();
    if (!ps.length) throw new Error('Nothing ticked to put on the layout.');
    if (ps.length > 20) throw new Error(`That makes ${ps.length} pages; a layout holds 20. Use a bigger grid or untick some sections.`);
    if (name.trim().length < 2) throw new Error('Give the layout a name.');
    if (into && !confirm(`This replaces every page of ${into.name} with the menu. Carry on?`)) return;
    const l = into ?? await adminCall<{ id: number }>('POST', '/layouts', { name: name.trim() });
    await adminCall('POST', `/layouts/${l.id}`, { name: name.trim(), cols: grid.cols, rows: grid.rows, pages: ps });
    onMade(l.id);
  });

  const counts: Record<string, number> = {};
  for (const r of secs?.flatMap((s) => s.rows) ?? []) counts[rowClass(r)] = (counts[rowClass(r)] ?? 0) + 1;

  return (
    <section>
      <div className="bo-head">
        <h1><button className="bo-link" onClick={onBack}>{into ? into.name : 'Till layouts'}</button> / From a menu</h1>
        {secs && <button className="bo-btn primary" disabled={act.busy} onClick={build}>Build layout</button>}
      </div>
      {act.error && <div className="bo-error">{act.error}</div>}

      {!secs ? (
        <div className="mi-input">
          <p className="bo-muted">Upload the menu as a PDF (saved from the design file, not a scan), a Word file or text, or paste the menu text. Each section becomes a page and each item a button, in the order on the menu, matched to what the site sells at its own prices.</p>
          <div className="ly-settings">
            <label>Site<select value={site} onChange={(e) => setSite(e.target.value)}>{sites.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}</select></label>
            <label>Layout name<input value={name} maxLength={40} placeholder="e.g. Rusty Gun winter food" onChange={(e) => setName(e.target.value)} /></label>
          </div>
          <label className="mi-file">Menu file<input type="file" accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" onChange={(e) => onFile(e.target.files?.[0])} disabled={act.busy} /></label>
          {fileNote && <div className="bo-card ok">{fileNote}</div>}
          <label>Menu text<textarea rows={16} value={text} maxLength={100000} placeholder={'STARTERS\nSoup of the Day  6.50\nChicken Wings  8.50\nMAINS\nFish & Chips  16.95'} onChange={(e) => setText(e.target.value)} /></label>
          <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy || !site || text.trim().length < 3} onClick={match}>{act.busy ? 'Working…' : 'Match to products'}</button></div>
        </div>
      ) : (
        <>
          <div className="ly-settings">
            <label>Layout name<input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /></label>
            <label>Columns<select value={grid.cols} onChange={(e) => setGrid((g) => ({ ...g, cols: Number(e.target.value) }))}>{[3, 4, 5, 6, 7, 8].map((v) => <option key={v}>{v}</option>)}</select></label>
            <label>Rows<select value={grid.rows} onChange={(e) => setGrid((g) => ({ ...g, rows: Number(e.target.value) }))}>{[3, 4, 5, 6, 7, 8].map((v) => <option key={v}>{v}</option>)}</select></label>
            <button className="bo-btn" onClick={() => setSecs(null)}>Back to the menu text</button>
          </div>
          <p className="bo-muted">
            <span className="mi-pill matched">Matched {counts.matched ?? 0}</span> <span className="mi-pill guess">Check {counts.guess ?? 0}</span> <span className="mi-pill missing">Not found {counts.missing ?? 0}</span>
            {' '}Ticked items become buttons, {pages().length} page{pages().length === 1 ? '' : 's'}. Amber rows are best guesses: check them. Prices on the till stay as set for the site.
          </p>
          {secs.map((s, si) => (
            <div key={si} className="mi-sec" style={{ borderLeftColor: COLOURS[si % COLOURS.length] }}>
              <div className="mi-sec-head">
                <input type="checkbox" checked={s.use} aria-label={`Use ${s.name}`} onChange={(e) => setSecs((xs) => xs && xs.map((x, i) => (i === si ? { ...x, use: e.target.checked } : x)))} />
                <input value={s.name} maxLength={20} aria-label="Page name" onChange={(e) => setSecs((xs) => xs && xs.map((x, i) => (i === si ? { ...x, name: e.target.value } : x)))} />
                <label className="ly-inline">Top level<select value={s.top} onChange={(e) => setSecs((xs) => xs && xs.map((x, i) => (i === si ? { ...x, top: e.target.value } : x)))}>
                  {['Food', 'Drink', 'Accommodation', 'Retail'].map((t) => <option key={t}>{t}</option>)}
                </select></label>
                <span className="bo-muted">{s.rows.filter((r) => r.use && r.pick).length} buttons</span>
              </div>
              {s.use && (
                <table className="bo-table mi-table">
                  <thead><tr><th /><th>On the menu</th><th className="num">Menu</th><th>Till product</th><th className="num">Till</th><th /></tr></thead>
                  <tbody>{s.rows.map((r, ri) => {
                    const cls = rowClass(r);
                    const differs = r.pick && r.pricePence !== null && r.pricePence !== r.pick.pricePence;
                    return (
                      <tr key={ri} className={`mi-row ${cls} ${r.use ? '' : 'off'}`}>
                        <td><input type="checkbox" checked={r.use} disabled={!r.pick} aria-label={`Use ${r.name}`} onChange={(e) => setRow(si, ri, (x) => ({ ...x, use: e.target.checked }))} /></td>
                        <td>{r.name}{r.extra && <span className="bo-muted"> (extra)</span>}</td>
                        <td className="num">{pounds(r.pricePence)}</td>
                        <td>
                          <select value={r.pick?.plu ?? ''} onChange={(e) => {
                            const v = e.target.value;
                            if (v === 'other') { setChoosing({ s: si, r: ri }); return; }
                            if (v === 'new') { setAdding({ s: si, r: ri }); return; }
                            const m = [r.match, ...r.alternatives].find((x) => x && String(x.plu) === v) ?? null;
                            setRow(si, ri, (x) => ({ ...x, pick: m, use: !!m }));
                          }}>
                            <option value="">{r.pick ? 'Skip this item' : 'Not found'}</option>
                            {r.pick && ![r.match, ...r.alternatives].some((x) => x?.plu === r.pick!.plu) && <option value={r.pick.plu}>{r.pick.name} (PLU {r.pick.plu})</option>}
                            {[r.match, ...r.alternatives].filter((x): x is Match => !!x).map((m) => <option key={m.plu} value={m.plu}>{m.name} (PLU {m.plu})</option>)}
                            <option value="other">Search for another product…</option>
                            <option value="new">Add as a new product…</option>
                          </select>
                        </td>
                        <td className={`num ${differs ? 'bo-bad' : ''}`} title={differs ? 'The till price for this site is different from the menu' : undefined}>{r.pick ? pounds(r.pick.pricePence) : ''}</td>
                        <td><span className={`mi-pill ${cls === 'matched' && differs ? 'guess' : cls}`}>{cls === 'missing' ? 'Not found' : cls === 'guess' ? 'Check' : differs ? 'Price differs' : 'OK'}</span></td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              )}
            </div>
          ))}
          <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy} onClick={build}>Build layout</button></div>
        </>
      )}

      {choosing && secs && <ChooseProduct onSignedOut={onSignedOut} onClose={() => setChoosing(null)} start={secs[choosing.s]!.rows[choosing.r]!.name}
        onPick={(p) => { setRow(choosing.s, choosing.r, (x) => ({ ...x, pick: { plu: p.plu, name: p.name, pricePence: p.master_price_pence, score: 1 }, use: true })); setChoosing(null); }} />}
      {adding && secs && <AddProduct site={site} section={secs[adding.s]!.name} row={secs[adding.s]!.rows[adding.r]!} onSignedOut={onSignedOut} onClose={() => setAdding(null)}
        onAdded={(m) => { setRow(adding.s, adding.r, (x) => ({ ...x, pick: m, use: true })); setAdding(null); }} />}
    </section>
  );
}

function ChooseProduct({ start, onPick, onClose, onSignedOut }: { start: string; onPick: (p: Found) => void; onClose: () => void; onSignedOut: () => void }) {
  const [q, setQ] = useState(start.split(' ').slice(0, 2).join(' '));
  const [found, setFound] = useState<Found[]>([]);
  const act = useAction(onSignedOut);
  const search = () => act.run(async () => setFound((await adminCall<{ products: Found[] }>('GET', `/products?q=${encodeURIComponent(q.trim())}`)).products.filter((p) => p.active).slice(0, 40)));
  return (
    <Modal title="Choose the till product" onClose={onClose}>
      {act.error && <div className="bo-error">{act.error}</div>}
      <form onSubmit={(e) => { e.preventDefault(); search(); }} className="mi-search">
        <input value={q} autoFocus placeholder="Name, PLU or category" onChange={(e) => setQ(e.target.value)} /><button className="bo-btn" disabled={q.trim().length < 2 || act.busy}>Search</button>
      </form>
      <div className="ly-results">{found.map((p) => (
        <button key={p.plu} className="ly-result" onClick={() => onPick(p)}>
          <span>{p.name}</span><span className="bo-muted">{[p.category, pounds(p.master_price_pence), `PLU ${p.plu}`].filter(Boolean).join(' · ')}</span>
        </button>
      ))}</div>
      <p className="bo-muted">The till uses the site's own price where it has one. If the site doesn't sell this product yet, switch it on in Products.</p>
    </Modal>
  );
}

function AddProduct({ site, section, row, onAdded, onClose, onSignedOut }: {
  site: string; section: string; row: Row; onAdded: (m: Match) => void; onClose: () => void; onSignedOut: () => void;
}) {
  const act = useAction(onSignedOut);
  const drink = DRINK_WORDS.test(section);
  const [f, setF] = useState({ plu: '', name: row.name.slice(0, 80), category: section.slice(0, 60), price: row.pricePence !== null ? (row.pricePence / 100).toFixed(2) : '',
    vat: 'STD', course: drink ? 'drinks' : /dessert|pudding/i.test(section) ? 'dessert' : /starter|small|nibble|side/i.test(section) ? 'small' : 'large', station: drink ? 'bar' : 'kitchen' });
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const save = () => act.run(async () => {
    const plu = Number(f.plu), price = toPence(f.price);
    if (!Number.isInteger(plu) || plu < 1) throw new Error('Give it a PLU number.');
    if (price === null) throw new Error('Give it a price.');
    await adminCall('POST', '/products', { plu, name: f.name, category: f.category || null, vat: f.vat, course: f.course, station: f.station, masterPricePence: price });
    await adminCall('POST', `/products/${plu}/sites/${site}`, { available: true, pricePence: null, name: null });
    onAdded({ plu, name: f.name, pricePence: price, score: 1 });
  });
  return (
    <Modal title="Add a new product" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        {act.error && <div className="bo-error">{act.error}</div>}
        <label>PLU<input value={f.plu} inputMode="numeric" autoFocus onChange={(e) => set('plu', e.target.value.replace(/\D/g, ''))} required /></label>
        <label>Name<input value={f.name} maxLength={80} onChange={(e) => set('name', e.target.value)} required /></label>
        <label>Category<input value={f.category} maxLength={60} onChange={(e) => set('category', e.target.value)} /></label>
        <label>Innventure price (£)<input value={f.price} inputMode="decimal" onChange={(e) => set('price', e.target.value)} required /></label>
        <label>VAT<select value={f.vat} onChange={(e) => set('vat', e.target.value)}><option value="STD">Standard</option><option value="RED">Reduced</option><option value="ZERO">Zero</option><option value="NA">Not applicable</option></select></label>
        <label>Course<select value={f.course} onChange={(e) => set('course', e.target.value)}>
          <option value="drinks">Drinks</option><option value="small">Small plates</option><option value="large">Large plates</option><option value="dessert">Desserts</option><option value="none">No course</option>
        </select></label>
        <label>Goes to<select value={f.station} onChange={(e) => set('station', e.target.value)}><option value="kitchen">Kitchen</option><option value="bar">Bar</option><option value="none">Nowhere</option></select></label>
        <p className="bo-muted">It is switched on at this site only, at this price. Set allergens, options and other sites' prices in Products afterwards. It also needs its Dish Reference in IndiCater.</p>
        <div className="bo-actions"><button type="button" className="bo-btn" onClick={onClose}>Cancel</button><button className="bo-btn primary" disabled={act.busy}>Add product</button></div>
      </form>
    </Modal>
  );
}
