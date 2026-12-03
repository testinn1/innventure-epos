import { useState } from 'react';
import { adminCall, COURSE_LABEL, pounds, toPence, when } from './api';
import { Modal, type PageProps, SiteSelect, useAction, useLoad } from './shared';

interface Row { plu: number; name: string; category: string | null; course: string; station: string; vat: string;
  master_price_pence: number; active: boolean; sites: number; site_prices: number; site_price: number | null; total: number }

export function Products({ sites, onSignedOut }: PageProps) {
  const [q, setQ] = useState('');
  const [site, setSite] = useState('');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<number | 'new' | null>(null);
  const list = useLoad(() => adminCall<{ total: number; products: Row[] }>('GET',
    `/products?q=${encodeURIComponent(q)}&offset=${offset}${site ? `&site=${site}` : ''}`), [q, site, offset], onSignedOut);

  return (
    <section>
      <div className="bo-head">
        <h1>Products &amp; prices</h1>
        <span className="bo-row-actions">
          {site && <button className="bo-btn" title="Items sold by weight at this site, with the till's price per kg, to check against or load into the scale software"
            onClick={async () => {
              const r = await adminCall<{ items: { plu: number; name: string; per_kg_pence: number }[] }>('GET', `/scale-prices/${site}`);
              const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
              const csv = ['PLU,Name,Price per kg,Price per 100g',
                ...r.items.map((i) => [i.plu, q(i.name), (i.per_kg_pence / 100).toFixed(2), (Math.round(i.per_kg_pence / 10) / 100).toFixed(2)].join(','))].join('\r\n');
              const a = document.createElement('a');
              a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
              a.download = `scale-prices-${site}-${new Date().toISOString().slice(0, 10)}.csv`;
              a.click();
              URL.revokeObjectURL(a.href);
            }}>Scale price list</button>}
          <button className="bo-btn primary" onClick={() => setOpen('new')}>Add product</button>
        </span>
      </div>
      <div className="bo-filters">
        <input placeholder="Search name, PLU or category" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} />
        <SiteSelect sites={sites} value={site} onChange={(v) => { setSite(v); setOffset(0); }} />
        <span className="bo-muted">{list.data ? `${list.data.total} products` : ''}</span>
      </div>
      {list.error && <div className="bo-error">{list.error}</div>}
      <table className="bo-table">
        <thead><tr><th>PLU</th><th>Name</th><th>Category</th><th>Course</th><th>VAT</th>
          <th className="num">Master</th>{site ? <th className="num">At site</th> : <th className="num">Sites</th>}<th>Own prices</th></tr></thead>
        <tbody>
          {list.data?.products.map((p) => (
            <tr key={p.plu} className={p.active ? 'click' : 'click off'} onClick={() => setOpen(p.plu)}>
              <td className="mono">{p.plu}</td><td>{p.name}</td><td className="bo-muted">{p.category}</td>
              <td>{COURSE_LABEL[p.course]}</td><td>{p.vat === 'STD' ? '20%' : p.vat}</td>
              <td className="num">{pounds(p.master_price_pence)}</td>
              {site ? <td className="num">{pounds(p.site_price)}</td> : <td className="num">{p.sites}</td>}
              <td>{p.site_prices > 0 ? `${p.site_prices} site${p.site_prices > 1 ? 's' : ''}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.data && list.data.total > 100 && (
        <div className="bo-pager">
          <button className="bo-btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>Previous</button>
          <span>{offset + 1}–{Math.min(offset + 100, list.data.total)} of {list.data.total}</span>
          <button className="bo-btn" disabled={offset + 100 >= list.data.total} onClick={() => setOffset(offset + 100)}>Next</button>
        </div>
      )}
      {open !== null && <ProductEditor plu={open === 'new' ? null : open} onSignedOut={onSignedOut}
        onClose={() => { setOpen(null); list.reload(); }} />}
    </section>
  );
}

interface Detail {
  product: { plu: number; name: string; category: string | null; measure: string | null; course: string; station: string;
    master_price_pence: number; service_charge_exempt: boolean; sold_by_weight: boolean; active: boolean; vat: string;
    alcohol?: boolean; takeaway_vat?: string | null; modifier_groups?: number[]; demand_count?: string;
    open_price?: boolean; open_price_max_pence?: number | null; accommodation?: boolean };
  sites: { id: number; code: string; name: string; available: boolean | null; price_pence: number | null }[];
  history: { at: string; event: string; site_id: number | null; data: Record<string, unknown>; by: string | null }[];
}

function ProductEditor({ plu, onClose, onSignedOut }: { plu: number | null; onClose: () => void; onSignedOut: () => void }) {
  const detail = useLoad(() => (plu ? adminCall<Detail>('GET', `/products/${plu}`) : Promise.resolve(null)), [plu], onSignedOut);
  const groups = useLoad(() => adminCall<{ groups: { id: number; name: string; active: boolean }[] }>('GET', '/modifiers'), [], onSignedOut);
  const [mods, setMods] = useState<number[] | null>(null);
  const act = useAction(onSignedOut);
  const [form, setForm] = useState<Record<string, string | boolean> | null>(null);
  const p = detail.data?.product;
  const f = form ?? (p ? { plu: String(p.plu), name: p.name, category: p.category ?? '', measure: p.measure ?? '', vat: p.vat, course: p.course, station: p.station,
    master: (p.master_price_pence / 100).toFixed(2), exempt: p.service_charge_exempt, active: p.active, alcohol: !!p.alcohol, takeaway: p.takeaway_vat ?? '', demand: p.demand_count ?? 'auto',
    open: !!p.open_price, openMax: p.open_price_max_pence ? (p.open_price_max_pence / 100).toFixed(2) : '', accommodation: !!p.accommodation }
    : plu === null ? { plu: '', name: '', category: '', measure: '', vat: 'STD', course: 'large', station: 'kitchen', master: '', exempt: false, active: true, alcohol: false, takeaway: '', demand: 'auto', open: false, openMax: '', accommodation: false } : null);
  const chosen = mods ?? p?.modifier_groups ?? [];
  if (!f) return <Modal title="Loading…" onClose={onClose}><div /></Modal>;
  const set = (k: string, v: string | boolean) => setForm({ ...f, [k]: v });

  const save = () => act.run(async () => {
    const master = toPence(String(f.master));
    if (master === null) throw new Error('Enter a price like 12.50');
    const openMax = f.open ? toPence(String(f.openMax)) : null;
    if (f.open && !openMax) throw new Error('Set the most the typed price can be, like 3000.00');
    const body = { name: f.name, category: f.category || null, measure: f.measure || null, vat: f.vat, course: f.course, station: f.station,
      masterPricePence: master, serviceChargeExempt: f.exempt, active: f.active,
      alcohol: Boolean(f.alcohol), takeawayVat: f.takeaway ? String(f.takeaway) : null, modifierGroups: chosen, demandCount: String(f.demand ?? 'auto'),
      openPrice: Boolean(f.open), openPriceMaxPence: openMax, accommodation: Boolean(f.accommodation) };
    if (plu === null) await adminCall('POST', '/products', { ...body, plu: Number(f.plu) });
    else await adminCall('POST', `/products/${plu}`, body);
    onClose();
  });

  return (
    <Modal title={plu === null ? 'Add product' : `${p?.name ?? ''}`} onClose={onClose}>
      <div className="bo-grid2">
        {plu === null && <label>PLU<input inputMode="numeric" value={String(f.plu)} onChange={(e) => set('plu', e.target.value.replace(/\D/g, ''))} /></label>}
        <label className="wide">Name<input value={String(f.name)} maxLength={80} onChange={(e) => set('name', e.target.value)} /></label>
        <label>Category<input value={String(f.category)} maxLength={60} onChange={(e) => set('category', e.target.value)} /></label>
        <label>Size (e.g. 175ml, Pint, Bottle)<input value={String(f.measure)} maxLength={30} onChange={(e) => set('measure', e.target.value)} /></label>
        <label>Master price (£)<input inputMode="decimal" value={String(f.master)} onChange={(e) => set('master', e.target.value)} /></label>
        <label>Course<select value={String(f.course)} onChange={(e) => set('course', e.target.value)}>
          {Object.entries(COURSE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label>Goes to<select value={String(f.station)} onChange={(e) => set('station', e.target.value)}>
          <option value="kitchen">Kitchen</option><option value="bar">Bar</option><option value="none">No ticket</option></select></label>
        <label>VAT<select value={String(f.vat)} onChange={(e) => set('vat', e.target.value)}>
          <option value="STD">Standard 20%</option><option value="ZERO">Zero rated</option><option value="NA">Not applicable</option><option value="RED">Reduced 5%</option></select></label>
        <label className="check"><input type="checkbox" checked={Boolean(f.exempt)} onChange={(e) => set('exempt', e.target.checked)} />No service charge on this item</label>
        <label className="check"><input type="checkbox" checked={Boolean(f.active)} onChange={(e) => set('active', e.target.checked)} />On sale</label>
        <label className="check"><input type="checkbox" checked={Boolean(f.alcohol)} onChange={(e) => set('alcohol', e.target.checked)} />Alcohol (Challenge 25, licensed hours)</label>
        <label>VAT when taken away<select value={String(f.takeaway)} onChange={(e) => set('takeaway', e.target.value)}>
          <option value="">Same as eaten in</option><option value="ZERO">Zero rated (cold food and drink)</option><option value="STD">Standard 20%</option><option value="NA">Not applicable</option></select></label>
        <label className="check"><input type="checkbox" checked={Boolean(f.open)} onChange={(e) => set('open', e.target.checked)} />Price typed on the till (with a reference)</label>
        {Boolean(f.open) && <label>Most it can be (£)<input inputMode="decimal" value={String(f.openMax)} onChange={(e) => set('openMax', e.target.value)} /></label>}
        <label className="check"><input type="checkbox" checked={Boolean(f.accommodation)} onChange={(e) => set('accommodation', e.target.checked)} />Accommodation (can be paid elsewhere; not in Workforce sales)</label>
        <label>Counts for scheduling<select value={String(f.demand ?? 'auto')} onChange={(e) => set('demand', e.target.value)}>
          <option value="auto">From the course (food = plate, drinks = glass)</option><option value="plate">1 plate each</option>
          <option value="glass">1 glass each</option><option value="none">Not counted</option></select></label>
        {(groups.data?.groups.filter((g) => g.active || chosen.includes(g.id)).length ?? 0) > 0 && <div className="wide">
          <div className="bo-muted">Options when added on the till</div>
          {groups.data!.groups.filter((g) => g.active || chosen.includes(g.id)).map((g) => (
            <label key={g.id} className="check"><input type="checkbox" checked={chosen.includes(g.id)}
              onChange={(e) => setMods(e.target.checked ? [...chosen, g.id] : chosen.filter((x) => x !== g.id))} />{g.name}</label>
          ))}
        </div>}
      </div>
      {act.error && <div className="bo-error">{act.error}</div>}
      <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy} onClick={save}>{plu === null ? 'Add product' : 'Save'}</button></div>

      {detail.data && <SitePrices plu={plu!} detail={detail.data} reload={detail.reload} onSignedOut={onSignedOut} />}
      {detail.data && detail.data.history.length > 0 && (<>
        <h3>Recent changes</h3>
        <ul className="bo-history">{detail.data.history.map((h, i) => (
          <li key={i}><span className="bo-muted">{when(h.at)}</span> {h.by ?? 'Import / system'}: {describe(h, detail.data!.sites)}</li>))}</ul>
      </>)}
    </Modal>
  );
}

function describe(h: Detail['history'][number], sites: Detail['sites']) {
  const d = h.data as Record<string, number | string | boolean | null>;
  if (h.event === 'product.change') {
    return d.old_price != null && d.old_price !== d.price ? `master price ${pounds(d.old_price as number)} → ${pounds(d.price as number)}` : `details saved (master ${pounds(d.price as number)})`;
  }
  const site = sites.find((s) => s.id === h.site_id)?.name ?? 'a site';
  if (d.available === false) return `stopped selling at ${site}`;
  return `${site}: ${d.price == null ? 'master price' : pounds(d.price as number)}`;
}

function SitePrices({ plu, detail, reload, onSignedOut }: { plu: number; detail: Detail; reload: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const master = detail.product.master_price_pence;
  const save = (code: string, available: boolean, priceText: string | null) => act.run(async () => {
    let price: number | null = null;
    if (priceText !== null && priceText.trim() !== '') {
      price = toPence(priceText);
      if (price === null) throw new Error('Enter a price like 12.50');
      if (price === master) price = null;
    }
    await adminCall('POST', `/products/${plu}/sites/${code}`, { available, pricePence: price });
    setEdits((e) => { const n = { ...e }; delete n[code]; return n; });
    reload();
  });
  return (<>
    <h3>At each site</h3>
    <p className="bo-muted">Leave the price empty to charge the master price ({pounds(master)}).</p>
    {act.error && <div className="bo-error">{act.error}</div>}
    <table className="bo-table compact">
      <thead><tr><th>Site</th><th>Sells it</th><th>Price</th><th /></tr></thead>
      <tbody>{detail.sites.map((s) => {
        const text = edits[s.code] ?? (s.price_pence == null ? '' : (s.price_pence / 100).toFixed(2));
        return (
          <tr key={s.code}>
            <td>{s.name}</td>
            <td><input type="checkbox" checked={!!s.available} disabled={act.busy}
              onChange={(e) => save(s.code, e.target.checked, s.price_pence == null ? null : (s.price_pence / 100).toFixed(2))} /></td>
            <td><input className="bo-price" inputMode="decimal" placeholder={(master / 100).toFixed(2)} value={text}
              onChange={(e) => setEdits({ ...edits, [s.code]: e.target.value })} disabled={!s.available} /></td>
            <td>{edits[s.code] !== undefined && <button className="bo-btn small" disabled={act.busy} onClick={() => save(s.code, true, edits[s.code]!)}>Save</button>}</td>
          </tr>
        );
      })}</tbody>
    </table>
  </>);
}

interface Issue { kind: string; plu: string | null; name: string; detail: string }
interface ImportResult { summary: Record<string, number>; issues: Issue[]; applied?: Record<string, number> }

export function ImportPage({ onSignedOut }: PageProps) {
  const act = useAction(onSignedOut);
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [kind, setKind] = useState('');

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name); setResult(null);
    const text = await file.text();
    setCsv(text);
    act.run(async () => setResult(await adminCall<ImportResult>('POST', '/import/tevalis', { csv: text, apply: false })));
  };
  const apply = () => act.run(async () => setResult(await adminCall<ImportResult>('POST', '/import/tevalis', { csv, apply: true })));
  const kinds = result ? [...new Set(result.issues.map((i) => i.kind))] : [];
  const shown = result?.issues.filter((i) => !kind || i.kind === kind) ?? [];

  return (
    <section>
      <div className="bo-head"><h1>Import from Tevalis</h1></div>
      <div className="bo-card">
        <p>In Tevalis, export <strong>Product Bulk Update</strong> for the Innventure package, then choose the file here. You will see what will change before anything is saved. Sites with their own price in Tevalis keep it; every other site sells at the Innventure price. £0 prices are kept as they are.</p>
        <label className="bo-file"><input type="file" accept=".csv,text/csv" onChange={(e) => pick(e.target.files?.[0])} />{fileName || 'Choose the export file'}</label>
        {act.busy && <p className="bo-muted">Working…</p>}
        {act.error && <div className="bo-error">{act.error}</div>}
      </div>
      {result && (<>
        <div className="bo-stats">
          <div><b>{result.summary.products}</b>products</div>
          <div><b>{result.summary.sitePrices}</b>site listings</div>
          <div><b>{result.summary.siteOverrides}</b>with their own site price</div>
          <div className={result.issues.length ? 'warn' : ''}><b>{result.issues.length}</b>things to check</div>
        </div>
        {result.applied ? (
          <div className="bo-card ok">
            <strong>Imported.</strong> {result.applied.productsCreated} products added, {result.applied.productsUpdated} updated,
            {' '}{result.applied.sitePricesChanged} site prices set, {result.applied.switchedOff} items switched off at sites that no longer list them.
            Every change is in Activity under your name.
          </div>
        ) : (
          <div className="bo-card">
            <p>Each site will sell exactly what its Tevalis price group lists. Anything a site no longer lists is switched off there (not deleted). Items with problems below are skipped or flagged.</p>
            <button className="bo-btn primary" disabled={act.busy} onClick={apply}>Import {result.summary.products} products</button>
          </div>
        )}
        {result.issues.length > 0 && (<>
          <div className="bo-filters">
            <h3>Things to check</h3>
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">All ({result.issues.length})</option>
              {kinds.map((k) => <option key={k} value={k}>{k} ({result.issues.filter((i) => i.kind === k).length})</option>)}
            </select>
          </div>
          <table className="bo-table compact">
            <thead><tr><th>Type</th><th>PLU</th><th>Item</th><th>What happened</th></tr></thead>
            <tbody>{shown.slice(0, 500).map((i, n) => <tr key={n}><td>{i.kind}</td><td className="mono">{i.plu}</td><td>{i.name}</td><td>{i.detail}</td></tr>)}</tbody>
          </table>
        </>)}
      </>)}
    </section>
  );
}
