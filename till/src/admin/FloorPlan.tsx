import { useEffect, useRef, useState } from 'react';
import { adminCall } from './api';
import { type PageProps, SiteSelect, useAction } from './shared';

interface T { id?: number; key: string; label: string; seats: number; shape: 'square' | 'round' | 'rect'; x: number; y: number; w: number; h: number }
interface Area { id?: number; key: string; name: string; tables: T[] }
type Loaded = { areas: { id: number; name: string; tables: Omit<T, 'key'>[] }[] };

let n = 0;
const k = () => `k${++n}`;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const SIZE = { square: [8, 8], round: [7, 7], rect: [14, 8] } as const;

/** Draw each site's tables: drag them about, set names, seats and shapes. */
export function FloorPlan({ sites, onSignedOut }: PageProps) {
  const [site, setSite] = useState(sites[0]?.code ?? '');
  const [areas, setAreas] = useState<Area[]>([]);
  const [areaKey, setAreaKey] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const act = useAction(onSignedOut);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ key: string; dx: number; dy: number } | null>(null);

  const load = (data: Loaded, keepIndex = 0) => {
    const a = data.areas.map((x) => ({ id: x.id, key: k(), name: x.name, tables: x.tables.map((t) => ({ ...t, key: k() })) }));
    setAreas(a); setAreaKey(a[Math.min(keepIndex, a.length - 1)]?.key ?? null); setSel(null); setDirty(false);
  };
  useEffect(() => { if (site) act.run(async () => load(await adminCall<Loaded>('GET', `/floor/${site}`))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [site]);

  const area = areas.find((a) => a.key === areaKey) ?? null;
  const table = area?.tables.find((t) => t.key === sel) ?? null;
  const change = (fn: (a: Area[]) => Area[]) => { setAreas(fn); setDirty(true); setNote(null); };
  const setTable = (patch: Partial<T>) => change((all) => all.map((a) => a.key !== areaKey ? a : { ...a, tables: a.tables.map((t) => t.key === sel ? { ...t, ...patch } : t) }));
  const allLabels = areas.flatMap((a) => a.tables.map((t) => t.label.toLowerCase()));

  const addTable = (shape: T['shape']) => {
    if (!area) return;
    let i = area.tables.length + 1;
    while (allLabels.includes(String(i))) i++;
    const [w, h] = SIZE[shape];
    const t: T = { key: k(), label: String(i), seats: shape === 'rect' ? 6 : shape === 'round' ? 2 : 4, shape, x: 4 + ((area.tables.length * 12) % 84), y: 4 + Math.floor(area.tables.length / 7) * 14 % 84, w, h };
    change((all) => all.map((a) => a.key === areaKey ? { ...a, tables: [...a.tables, t] } : a));
    setSel(t.key);
  };

  const pointer = (e: React.PointerEvent, t: T) => {
    const box = canvas.current!.getBoundingClientRect();
    drag.current = { key: t.key, dx: ((e.clientX - box.left) / box.width) * 100 - t.x, dy: ((e.clientY - box.top) / box.height) * 100 - t.y };
    setSel(t.key);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !canvas.current) return;
    const box = canvas.current.getBoundingClientRect();
    const x = Math.round(((e.clientX - box.left) / box.width) * 100 - d.dx);
    const y = Math.round(((e.clientY - box.top) / box.height) * 100 - d.dy);
    change((all) => all.map((a) => a.key !== areaKey ? a : { ...a, tables: a.tables.map((t) => t.key === d.key ? { ...t, x: clamp(x, 0, 100 - t.w), y: clamp(y, 0, 100 - t.h) } : t) }));
  };

  const save = () => act.run(async () => {
    const body = { areas: areas.map((a) => ({ ...(a.id ? { id: a.id } : {}), name: a.name.trim() || 'Area',
      tables: a.tables.map(({ key: _k, ...t }) => ({ ...t, label: t.label.trim(), x: clamp(t.x, 0, 99), y: clamp(t.y, 0, 99) })) })) };
    const keep = Math.max(0, areas.findIndex((a) => a.key === areaKey));
    load(await adminCall<Loaded>('POST', `/floor/${site}`, body), keep);
    setNote('Saved. Tills show the new plan straight away.');
  });

  return (
    <section>
      <div className="bo-head"><h1>Table plans</h1>
        <div className="bo-row-actions">
          <SiteSelect sites={sites} value={site} onChange={(c) => { if (!dirty || confirm('Leave without saving?')) setSite(c); }} all={null} />
          <button className="bo-btn primary" disabled={act.busy || !dirty} onClick={save}>Save plan</button>
        </div>
      </div>
      <p className="bo-muted">Drag tables into place. Names must be unique at the site; a table removed here is only switched off, so old bills still show it. Tills ask how many guests when a free table is opened.</p>
      {act.error && <div className="bo-error">{act.error}</div>}
      {note && <div className="bo-card ok">{note}</div>}

      <div className="fp-areas">
        {areas.map((a) => (
          <button key={a.key} className={`bo-btn small ${a.key === areaKey ? 'primary' : ''}`} onClick={() => { setAreaKey(a.key); setSel(null); }}>{a.name || 'Area'} ({a.tables.length})</button>
        ))}
        <button className="bo-btn small" onClick={() => { const a = { key: k(), name: `Area ${areas.length + 1}`, tables: [] }; change((all) => [...all, a]); setAreaKey(a.key); }}>+ Area</button>
        {area && <>
          <input className="fp-name" value={area.name} maxLength={30} onChange={(e) => change((all) => all.map((x) => x.key === areaKey ? { ...x, name: e.target.value } : x))} aria-label="Area name" />
          <button className="bo-btn small" onClick={() => { if (confirm(`Remove ${area.name} and its ${area.tables.length} tables?`)) { change((all) => all.filter((x) => x.key !== areaKey)); setAreaKey(areas.find((x) => x.key !== areaKey)?.key ?? null); } }}>Remove area</button>
        </>}
      </div>

      {area ? (
        <div className="fp-wrap">
          <div className="fp-canvas" ref={canvas} onPointerMove={move} onPointerUp={() => { drag.current = null; }} onPointerDown={(e) => { if (e.target === canvas.current) setSel(null); }}>
            {area.tables.map((t) => (
              <div key={t.key} className={`fp-table ${t.shape} ${t.key === sel ? 'sel' : ''}`} onPointerDown={(e) => pointer(e, t)}
                style={{ left: `${t.x}%`, top: `${t.y}%`, width: `${t.w}%`, height: `${t.h}%` }}>
                <b>{t.label}</b><span>{t.seats}</span>
              </div>
            ))}
          </div>
          <aside className="fp-side">
            <div className="bo-muted">Add a table</div>
            <div className="bo-row-actions">
              <button className="bo-btn small" onClick={() => addTable('square')}>Square</button>
              <button className="bo-btn small" onClick={() => addTable('round')}>Round</button>
              <button className="bo-btn small" onClick={() => addTable('rect')}>Long</button>
            </div>
            {table ? (
              <div className="fp-props">
                <label>Name<input value={table.label} maxLength={20} onChange={(e) => setTable({ label: e.target.value })} /></label>
                {allLabels.filter((l) => l === table.label.trim().toLowerCase()).length > 1 && <div className="bo-bad">Another table has this name</div>}
                <label>Seats<input type="number" min={1} max={40} value={table.seats} onChange={(e) => setTable({ seats: clamp(Number(e.target.value) || 1, 1, 40) })} /></label>
                <label>Shape<select value={table.shape} onChange={(e) => setTable({ shape: e.target.value as T['shape'] })}>
                  <option value="square">Square</option><option value="round">Round</option><option value="rect">Long</option></select></label>
                <label>Width<input type="range" min={3} max={40} value={table.w} onChange={(e) => setTable({ w: Number(e.target.value), x: clamp(table.x, 0, 100 - Number(e.target.value)) })} /></label>
                <label>Height<input type="range" min={3} max={40} value={table.h} onChange={(e) => setTable({ h: Number(e.target.value), y: clamp(table.y, 0, 100 - Number(e.target.value)) })} /></label>
                <label>Area<select value={areaKey ?? ''} onChange={(e) => {
                  const to = e.target.value; const t = table;
                  change((all) => all.map((a) => a.key === areaKey ? { ...a, tables: a.tables.filter((x) => x.key !== t.key) } : a.key === to ? { ...a, tables: [...a.tables, t] } : a));
                  setAreaKey(to);
                }}>{areas.map((a) => <option key={a.key} value={a.key}>{a.name}</option>)}</select></label>
                <button className="bo-btn" onClick={() => { change((all) => all.map((a) => a.key === areaKey ? { ...a, tables: a.tables.filter((x) => x.key !== sel) } : a)); setSel(null); }}>Remove table</button>
              </div>
            ) : <p className="bo-muted">Tap a table to change it.</p>}
          </aside>
        </div>
      ) : <p className="bo-muted">No areas yet. Add one (for example Restaurant, Bar, Garden), then add tables.</p>}
    </section>
  );
}
