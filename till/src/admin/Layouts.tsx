import { useEffect, useState } from 'react';
import { adminCall, pounds } from './api';
import { MenuImport } from './MenuImport';
import { Modal, type PageProps, useAction, useLoad } from './shared';

interface Button { pos: number; plu: number; label: string | null; colour: string | null; name?: string }
interface Page { name: string; section: string | null; colour: string | null; buttons: Button[] }
interface Layout { id: number; name: string; cols: number; rows: number; pages: Page[]; sites: string[] }
interface Summary { id: number; name: string; cols: number; rows: number; pages: number; sites: string[]; updated_at: string }
interface Product { plu: number; name: string; category: string | null; master_price_pence: number; active: boolean }

const COLOURS = ['#e8a640', '#c0392b', '#2e86de', '#27ae60', '#8e44ad', '#16a085', '#d35400', '#7f8c8d'];

/** Till layouts: which buttons sit where on each page. Prices still come from each site. */
export function Layouts({ sites, onSignedOut }: PageProps) {
  const list = useLoad(() => adminCall<{ layouts: Summary[] }>('GET', '/layouts'), [], onSignedOut);
  const siteList = useLoad(() => adminCall<{ sites: { code: string; name: string; till_layout_id: number | null }[] }>('GET', '/sites'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const [open, setOpen] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [fromMenu, setFromMenu] = useState(false);
  void sites;

  if (fromMenu) return <MenuImport sites={siteList.data?.sites ?? []} onSignedOut={onSignedOut} onBack={() => setFromMenu(false)}
    onMade={(id) => { setFromMenu(false); setOpen(id); }} />;
  if (open) return <Editor id={open} sites={siteList.data?.sites ?? []} onSignedOut={onSignedOut} onBack={() => { setOpen(null); list.reload(); }} />;

  return (
    <section>
      <div className="bo-head"><h1>Till layouts</h1><span className="bo-head-actions"><button className="bo-btn" onClick={() => setFromMenu(true)}>New from a menu</button> <button className="bo-btn primary" onClick={() => setAdding(true)}>New layout</button></span></div>
      <p className="bo-muted">A layout puts buttons in fixed places on pages. Several sites can share one; prices and what is sold still come from each site, so a button for something a site does not sell is simply left blank there. Sites with no layout show products by course and category.</p>
      {(list.error || act.error) && <div className="bo-error">{list.error ?? act.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Layout</th><th>Grid</th><th className="num">Pages</th><th>Used at</th><th /></tr></thead>
        <tbody>{list.data?.layouts.map((l) => (
          <tr key={l.id}>
            <td>{l.name}</td><td>{l.cols} × {l.rows}</td><td className="num">{l.pages}</td>
            <td>{l.sites.length ? l.sites.join(', ') : <span className="bo-muted">No sites</span>}</td>
            <td className="bo-row-actions"><button className="bo-btn small" onClick={() => setOpen(l.id)}>Edit</button></td>
          </tr>
        ))}</tbody>
      </table>

      <h2>Which layout each site uses</h2>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Layout</th></tr></thead>
        <tbody>{siteList.data?.sites.map((s) => (
          <tr key={s.code}><td>{s.name}</td><td>
            <select value={s.till_layout_id ?? ''} disabled={act.busy} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/sites/${s.code}/layout`, { layoutId: e.target.value ? Number(e.target.value) : null });
              siteList.reload(); list.reload();
            })}>
              <option value="">None (by course and category)</option>
              {list.data?.layouts.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </td></tr>
        ))}</tbody>
      </table>
      {adding && <NewLayout layouts={list.data?.layouts ?? []} sites={siteList.data?.sites ?? []} onSignedOut={onSignedOut}
        onClose={() => setAdding(false)} onMade={(id) => { setAdding(false); setOpen(id); }} />}
    </section>
  );
}

function NewLayout({ layouts, sites, onMade, onClose, onSignedOut }: {
  layouts: Summary[]; sites: { code: string; name: string }[]; onMade: (id: number) => void; onClose: () => void; onSignedOut: () => void;
}) {
  const act = useAction(onSignedOut);
  const [name, setName] = useState('');
  const [from, setFrom] = useState(sites[0] ? `site:${sites[0].code}` : 'empty');
  return (
    <Modal title="New layout" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const body = from.startsWith('site:') ? { name, fromSite: from.slice(5) } : from.startsWith('copy:') ? { name, copyFrom: Number(from.slice(5)) } : { name };
        onMade((await adminCall<{ id: number }>('POST', '/layouts', body)).id);
      }); }}>
        {act.error && <div className="bo-error">{act.error}</div>}
        <label>Name<input value={name} maxLength={40} placeholder="e.g. Pub standard" onChange={(e) => setName(e.target.value)} required autoFocus /></label>
        <label>Start from<select value={from} onChange={(e) => setFrom(e.target.value)}>
          {sites.map((s) => <option key={s.code} value={`site:${s.code}`}>{s.name}'s products, a page per category</option>)}
          {layouts.map((l) => <option key={l.id} value={`copy:${l.id}`}>A copy of {l.name}</option>)}
          <option value="empty">Empty</option>
        </select></label>
        <div className="bo-actions"><button type="button" className="bo-btn" onClick={onClose}>Cancel</button><button className="bo-btn primary" disabled={act.busy}>Create</button></div>
      </form>
    </Modal>
  );
}

function Editor({ id, sites, onBack, onSignedOut }: { id: number; sites: { code: string; name: string }[]; onBack: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [fromMenu, setFromMenu] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [l, setL] = useState<Layout | null>(null);
  const [page, setPage] = useState(0);
  const [cell, setCell] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);

  useEffect(() => { act.run(async () => setL(await adminCall<Layout>('GET', `/layouts/${id}`))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [id, reloadKey]);
  if (fromMenu && l) return <MenuImport sites={sites} into={{ id, name: l.name }} onSignedOut={onSignedOut} onBack={() => setFromMenu(false)}
    onMade={() => { setFromMenu(false); setDirty(false); setPage(0); setCell(null); setReloadKey((k) => k + 1); }} />;
  if (!l) return <section><button className="bo-btn" onClick={onBack}>Back</button>{act.error && <div className="bo-error">{act.error}</div>}</section>;

  const p = l.pages[page];
  const update = (fn: (x: Layout) => Layout) => { setL((x) => (x ? fn(x) : x)); setDirty(true); setNote(null); };
  const setPageData = (fn: (pg: Page) => Page) => update((x) => ({ ...x, pages: x.pages.map((pg, i) => (i === page ? fn(pg) : pg)) }));
  const at = (pos: number) => p?.buttons.find((b) => b.pos === pos) ?? null;
  const btn = cell !== null ? at(cell) : null;

  const place = (pr: Product) => {
    if (cell === null) return;
    setPageData((pg) => ({ ...pg, buttons: [...pg.buttons.filter((b) => b.pos !== cell), { pos: cell, plu: pr.plu, label: null, colour: null, name: pr.name }] }));
  };
  const drop = (to: number) => {
    if (dragFrom === null || dragFrom === to) return;
    setPageData((pg) => ({ ...pg, buttons: pg.buttons.map((b) => (b.pos === dragFrom ? { ...b, pos: to } : b.pos === to ? { ...b, pos: dragFrom } : b)) }));
    setCell(to); setDragFrom(null);
  };
  const save = () => act.run(async () => {
    const body = { name: l.name, cols: l.cols, rows: l.rows,
      pages: l.pages.map((pg) => ({ name: pg.name, section: pg.section?.trim() || null, colour: pg.colour, buttons: pg.buttons.map(({ name: _n, ...b }) => b) })) };
    setL(await adminCall<Layout>('POST', `/layouts/${id}`, body));
    setDirty(false);
    setNote(`Saved.${l.sites.length ? ` Tills at ${l.sites.join(', ')} pick it up when they next sign in.` : ''}`);
  });

  return (
    <section>
      <div className="bo-head">
        <h1><button className="bo-link" onClick={() => (!dirty || confirm('Leave without saving?')) && onBack()}>Till layouts</button> / {l.name}</h1>
        <span className="bo-head-actions"><button className="bo-btn" disabled={act.busy} onClick={() => (!dirty || confirm('Leave without saving?')) && setFromMenu(true)}>Fill from a menu</button> <button className="bo-btn primary" disabled={act.busy || !dirty} onClick={save}>Save layout</button></span>
      </div>
      {act.error && <div className="bo-error">{act.error}</div>}
      {note && <div className="bo-card ok">{note}</div>}
      <div className="ly-settings">
        <label>Name<input value={l.name} maxLength={40} onChange={(e) => update((x) => ({ ...x, name: e.target.value }))} /></label>
        <label>Columns<select value={l.cols} onChange={(e) => update((x) => ({ ...x, cols: Number(e.target.value) }))}>{[3, 4, 5, 6, 7, 8].map((v) => <option key={v}>{v}</option>)}</select></label>
        <label>Rows<select value={l.rows} onChange={(e) => update((x) => ({ ...x, rows: Number(e.target.value) }))}>{[3, 4, 5, 6, 7, 8].map((v) => <option key={v}>{v}</option>)}</select></label>
      </div>

      <p className="bo-muted">The till shows the top level first (Food, Drink, Accommodation, Retail), then the pages in it. Pages with no top level show under Other.</p>
      <div className="ly-sections">
        {[...new Set(l.pages.map((pg) => pg.section || 'Other'))].map((sec) => (
          <div key={sec} className="fp-areas ly-section"><b>{sec}</b>
            {l.pages.map((pg, i) => (pg.section || 'Other') !== sec ? null : (
              <button key={i} className={`bo-btn small ${i === page ? 'primary' : ''}`} style={pg.colour ? { borderBottom: `3px solid ${pg.colour}` } : undefined}
                onClick={() => { setPage(i); setCell(null); }}>{pg.name}</button>
            ))}
          </div>
        ))}
        <div className="fp-areas"><button className="bo-btn small" disabled={l.pages.length >= 20} onClick={() => { update((x) => ({ ...x, pages: [...x.pages, { name: `Page ${x.pages.length + 1}`, section: x.pages[page]?.section ?? 'Food', colour: null, buttons: [] }] })); setPage(l.pages.length); }}>+ Page</button></div>
      </div>

      {p ? (
        <div className="fp-wrap">
          <div>
            <div className="ly-page-tools">
              <label className="ly-inline">Top level<select value={p.section ?? ''} onChange={(e) => setPageData((pg) => ({ ...pg, section: e.target.value || null }))}>
                <option value="">Choose…</option>
                {[...new Set(['Food', 'Drink', 'Accommodation', 'Retail', ...(p.section ? [p.section] : [])])].map((t) => <option key={t}>{t}</option>)}
              </select></label>
              <label className="ly-inline">Page<input value={p.name} maxLength={20} aria-label="Page name" onChange={(e) => setPageData((pg) => ({ ...pg, name: e.target.value }))} /></label>
              <span className="ly-swatches">{[null, ...COLOURS].map((c) => (
                <button key={c ?? 'none'} className={`ly-swatch ${p.colour === c ? 'on' : ''}`} style={{ background: c ?? 'transparent' }} aria-label={c ? `Page colour ${c}` : 'No colour'}
                  onClick={() => setPageData((pg) => ({ ...pg, colour: c }))} />
              ))}</span>
              <button className="bo-btn small" disabled={page === 0} onClick={() => { update((x) => { const ps = [...x.pages]; [ps[page - 1], ps[page]] = [ps[page]!, ps[page - 1]!]; return { ...x, pages: ps }; }); setPage(page - 1); }}>◀</button>
              <button className="bo-btn small" disabled={page === l.pages.length - 1} onClick={() => { update((x) => { const ps = [...x.pages]; [ps[page + 1], ps[page]] = [ps[page]!, ps[page + 1]!]; return { ...x, pages: ps }; }); setPage(page + 1); }}>▶</button>
              <button className="bo-btn small" onClick={() => { if (confirm(`Remove page ${p.name}?`)) { update((x) => ({ ...x, pages: x.pages.filter((_, i) => i !== page) })); setPage(Math.max(0, page - 1)); setCell(null); } }}>Remove page</button>
            </div>
            <div className="ly-grid" style={{ gridTemplateColumns: `repeat(${l.cols}, 1fr)` }}>
              {Array.from({ length: l.cols * l.rows }, (_, pos) => {
                const b = at(pos);
                return (
                  <button key={pos} className={`ly-cell ${b ? 'full' : ''} ${cell === pos ? 'sel' : ''}`} style={b?.colour ? { borderLeft: `6px solid ${b.colour}` } : undefined}
                    draggable={!!b} onDragStart={() => setDragFrom(pos)} onDragOver={(e) => e.preventDefault()} onDrop={() => drop(pos)}
                    onClick={() => setCell(pos)}>
                    {b ? <><b>{b.label ?? b.name ?? `PLU ${b.plu}`}</b><span>{b.plu}</span></> : <span className="bo-muted">+</span>}
                  </button>
                );
              })}
            </div>
            {p.buttons.some((b) => b.pos >= l.cols * l.rows) && <div className="bo-bad">Some buttons are off the grid. Make the grid bigger, or they will be refused on save.</div>}
          </div>
          <aside className="fp-side">
            {cell === null ? <p className="bo-muted">Click a square to put a product there, or click a button to change it. Drag buttons to swap places.</p> : (
              <>
                {btn && <div className="fp-props">
                  <div><b>{btn.name ?? `PLU ${btn.plu}`}</b> <span className="bo-muted">PLU {btn.plu}</span></div>
                  <label>Button text<input value={btn.label ?? ''} maxLength={24} placeholder={btn.name ?? ''}
                    onChange={(e) => setPageData((pg) => ({ ...pg, buttons: pg.buttons.map((b) => b.pos === cell ? { ...b, label: e.target.value || null } : b) }))} /></label>
                  <span className="ly-swatches">{[null, ...COLOURS].map((c) => (
                    <button key={c ?? 'none'} className={`ly-swatch ${btn.colour === c ? 'on' : ''}`} style={{ background: c ?? 'transparent' }} aria-label={c ? `Button colour ${c}` : 'No colour'}
                      onClick={() => setPageData((pg) => ({ ...pg, buttons: pg.buttons.map((b) => b.pos === cell ? { ...b, colour: c } : b) }))} />
                  ))}</span>
                  <button className="bo-btn" onClick={() => setPageData((pg) => ({ ...pg, buttons: pg.buttons.filter((b) => b.pos !== cell) }))}>Remove button</button>
                </div>}
                <ProductSearch onPick={place} onSignedOut={onSignedOut} label={btn ? 'Swap for another product' : 'Put a product here'} />
              </>
            )}
          </aside>
        </div>
      ) : <p className="bo-muted">No pages yet. Add one.</p>}
    </section>
  );
}

function ProductSearch({ onPick, onSignedOut, label }: { onPick: (p: Product) => void; onSignedOut: () => void; label: string }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Product[]>([]);
  const act = useAction(onSignedOut);
  useEffect(() => {
    if (q.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => act.run(async () => setFound((await adminCall<{ products: Product[] }>('GET', `/products?q=${encodeURIComponent(q.trim())}`)).products.filter((p) => p.active).slice(0, 30))), 250);
    return () => clearTimeout(t);
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [q]);
  return (
    <div className="fp-props">
      <label>{label}<input value={q} placeholder="Name, PLU or category" onChange={(e) => setQ(e.target.value)} /></label>
      <div className="ly-results">
        {found.map((p) => (
          <button key={p.plu} className="ly-result" onClick={() => onPick(p)}>
            <span>{p.name}</span><span className="bo-muted">{[p.category, pounds(p.master_price_pence), `PLU ${p.plu}`].filter(Boolean).join(" · ")}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
