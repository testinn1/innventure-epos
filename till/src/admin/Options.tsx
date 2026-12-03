import { useState } from 'react';
import { adminCall, pounds, toPence, when } from './api';
import { Modal, type PageProps, SiteSelect, useAction, useLoad } from './shared';

interface Group {
  id: number; name: string; min_choices: number; max_choices: number; active: boolean;
  options: { id: number; name: string; price_pence: number; active: boolean; is_side?: boolean }[];
  products: { plu: number; name: string }[];
}
interface Note { id: number; applies_to: string; text: string; sort: number; active: boolean }

const rule = (g: Group) => g.min_choices > 0
  ? (g.max_choices === 1 ? 'Must choose one' : `Must choose ${g.min_choices}–${g.max_choices}`)
  : (g.max_choices === 1 ? 'Optional, one' : `Optional, up to ${g.max_choices}`);

/** Options on items (cooking, sauces, sides) and the quick notes the tills offer. */
export function OptionsPage({ onSignedOut }: PageProps) {
  const data = useLoad(() => adminCall<{ groups: Group[]; notes: Note[] }>('GET', '/modifiers'), [], onSignedOut);
  const [editing, setEditing] = useState<Group | 'new' | null>(null);
  const [notes, setNotes] = useState(false);
  return (
    <section>
      <div className="bo-head"><h1>Options &amp; notes</h1><button className="bo-btn primary" onClick={() => setEditing('new')}>Add option group</button></div>
      <p className="bo-muted">Option groups are the choices staff make when they add an item: a steak's cooking, a sauce, a side. A group can be required, and options can cost extra; the database adds the price, so the till can't change it. Every change is in the journal.</p>
      {data.error && <div className="bo-error">{data.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Group</th><th>Rule</th><th>Options</th><th>On items</th><th /></tr></thead>
        <tbody>{data.data?.groups.map((g) => (
          <tr key={g.id} className={g.active ? '' : 'off'}>
            <td>{g.name}</td><td>{rule(g)}</td>
            <td>{g.options.filter((o) => o.active).map((o) => o.price_pence ? `${o.name} (+${pounds(o.price_pence)})` : o.name).join(', ')}</td>
            <td>{g.products.length ? `${g.products.length}: ${g.products.slice(0, 3).map((p) => p.name).join(', ')}${g.products.length > 3 ? '…' : ''}` : <span className="bo-muted">none yet</span>}</td>
            <td className="bo-row-actions"><button className="bo-btn small" onClick={() => setEditing(g)}>Edit</button></td>
          </tr>
        ))}</tbody>
      </table>

      <div className="bo-head" style={{ marginTop: 32 }}><h2>Quick notes</h2><button className="bo-btn" onClick={() => setNotes(true)}>Edit quick notes</button></div>
      <p className="bo-muted">One-tap notes on the till, free of charge. "food" and "drinks" show on every food or drink item; a category name (for example Steaks or Draught) shows only on that category.</p>
      {Object.entries(group(data.data?.notes.filter((n) => n.active) ?? [])).map(([k, v]) => (
        <div key={k} className="bo-notes-row"><b>{k}</b>: {v.map((n) => n.text).join(' · ')}</div>
      ))}

      {editing && <EditGroup group={editing === 'new' ? null : editing} onSignedOut={onSignedOut}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); data.reload(); }} />}
      {notes && data.data && <EditNotes notes={data.data.notes} onSignedOut={onSignedOut}
        onClose={() => setNotes(false)} onSaved={() => { setNotes(false); data.reload(); }} />}
    </section>
  );
}

function group(notes: Note[]) {
  const by: Record<string, Note[]> = {};
  for (const n of notes) (by[n.applies_to] ??= []).push(n);
  return by;
}

function EditGroup({ group: g, onSaved, onClose, onSignedOut }: { group: Group | null; onSaved: () => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [name, setName] = useState(g?.name ?? '');
  const [required, setRequired] = useState((g?.min_choices ?? 1) > 0);
  const [max, setMax] = useState(String(g?.max_choices ?? 1));
  const [active, setActive] = useState(g?.active ?? true);
  const [options, setOptions] = useState(g?.options.map((o) => ({ id: o.id as number | undefined, name: o.name, price: (o.price_pence / 100).toFixed(2), active: o.active, side: !!o.is_side }))
    ?? [{ id: undefined, name: '', price: '0.00', active: true, side: false }]);
  const [plus, setPlus] = useState((g?.products ?? []).map((p) => p.plu).join(', '));
  const set = (i: number, patch: Partial<(typeof options)[number]>) => setOptions((os) => os.map((o, j) => (j === i ? { ...o, ...patch } : o)));
  return (
    <Modal title={g ? `Edit ${g.name}` : 'Add option group'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const maxN = Math.max(1, Number(max) || 1);
        const list = plus.split(/[\s,]+/).filter(Boolean).map(Number);
        if (list.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error('PLUs are whole numbers, separated by commas');
        const opts = options.filter((o) => o.name.trim()).map((o) => {
          const p = toPence(o.price);
          if (p === null) throw new Error(`Check the price for ${o.name}`);
          return { ...(o.id ? { id: o.id } : {}), name: o.name.trim(), pricePence: p, active: o.active, isSide: o.side };
        });
        const body = { name, minChoices: required ? 1 : 0, maxChoices: maxN, active, options: opts, plus: [...new Set(list)] };
        if (g) await adminCall('POST', `/modifiers/${g.id}`, body); else await adminCall('POST', '/modifiers', body);
        onSaved();
      }); }}>
        {act.error && <div className="bo-error">{act.error}</div>}
        <label>Name on the till<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cooking" required autoFocus /></label>
        <label className="bo-check"><input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> Staff must choose (for example a steak's cooking)</label>
        <label>Most choices<input type="number" min={1} max={10} value={max} onChange={(e) => setMax(e.target.value)} /></label>
        <div className="bo-muted">Options (the price is extra; leave £0.00 for free choices)</div>
        {options.map((o, i) => (
          <div key={i} className="bo-option-row">
            <input value={o.name} maxLength={60} placeholder="Option" onChange={(e) => set(i, { name: e.target.value })} />
            <input value={o.price} inputMode="decimal" style={{ width: 90 }} onChange={(e) => set(i, { price: e.target.value })} />
            <label className="bo-check"><input type="checkbox" checked={o.active} onChange={(e) => set(i, { active: e.target.checked })} /> On</label>
            <label className="bo-check" title="Counts as 1 plate for Workforce scheduling"><input type="checkbox" checked={o.side} onChange={(e) => set(i, { side: e.target.checked })} /> Side</label>
          </div>
        ))}
        <button type="button" className="bo-btn small" onClick={() => setOptions((os) => [...os, { id: undefined, name: '', price: '0.00', active: true, side: false }])}>Add option</button>
        <label>On these items (PLUs)<textarea rows={3} value={plus} onChange={(e) => setPlus(e.target.value)} placeholder="e.g. 237713, 237714" /></label>
        <label className="bo-check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> In use on the tills</label>
        <div className="bo-actions"><button type="button" className="bo-btn" onClick={onClose}>Cancel</button><button className="bo-btn primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function EditNotes({ notes, onSaved, onClose, onSignedOut }: { notes: Note[]; onSaved: () => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [rows, setRows] = useState(notes.map((n) => ({ id: n.id as number | undefined, appliesTo: n.applies_to, text: n.text, active: n.active })));
  const set = (i: number, patch: Partial<(typeof rows)[number]>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Modal title="Quick notes" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        await adminCall('POST', '/notes', { notes: rows.filter((r) => r.text.trim() && r.appliesTo.trim()).map((r) => ({ ...(r.id ? { id: r.id } : {}), appliesTo: r.appliesTo.trim(), text: r.text.trim(), active: r.active })) });
        onSaved();
      }); }}>
        {act.error && <div className="bo-error">{act.error}</div>}
        {rows.map((r, i) => (
          <div key={i} className="bo-option-row">
            <input value={r.appliesTo} maxLength={60} style={{ width: 140 }} placeholder="food, drinks or a category" onChange={(e) => set(i, { appliesTo: e.target.value })} />
            <input value={r.text} maxLength={40} placeholder="Note" onChange={(e) => set(i, { text: e.target.value })} />
            <label className="bo-check"><input type="checkbox" checked={r.active} onChange={(e) => set(i, { active: e.target.checked })} /> On</label>
          </div>
        ))}
        <button type="button" className="bo-btn small" onClick={() => setRows((rs) => [...rs, { id: undefined, appliesTo: 'food', text: '', active: true }])}>Add note</button>
        <div className="bo-actions"><button type="button" className="bo-btn" onClick={onClose}>Cancel</button><button className="bo-btn primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}

const REASON: Record<string, string> = { no_id: 'No ID', under_age: 'Under age', drunk: 'Drunk', proxy: 'Buying for someone under age', other: 'Other' };

/** Every refused sale, from every site's tills. */
export function RefusalsPage({ sites, onSignedOut }: PageProps) {
  const [site, setSite] = useState('');
  const list = useLoad(() => adminCall<{ refusals: { at: string; site: string; site_name: string; reason: string; note: string | null; staff: string }[] }>('GET', `/refusals${site ? `?site=${site}` : ''}`), [site], onSignedOut);
  return (
    <section>
      <div className="bo-head"><h1>Refusals register</h1><SiteSelect sites={sites} value={site} onChange={setSite} /></div>
      <p className="bo-muted">Recorded on the tills when staff refuse to serve someone. Kept permanently; nobody can edit or delete an entry.</p>
      {list.error && <div className="bo-error">{list.error}</div>}
      <table className="bo-table">
        <thead><tr><th>When</th><th>Site</th><th>Reason</th><th>Note</th><th>Staff</th></tr></thead>
        <tbody>{list.data?.refusals.map((r, i) => (
          <tr key={i}><td>{when(r.at)}</td><td>{r.site_name}</td><td>{REASON[r.reason] ?? r.reason}</td><td>{r.note ?? ''}</td><td>{r.staff}</td></tr>
        ))}</tbody>
      </table>
      {list.data?.refusals.length === 0 && <p className="bo-muted">No refusals recorded.</p>}
    </section>
  );
}

/** Accommodation rung on the tills, by day, to check against eviivo's takings. */
export function AccommodationPage({ sites, onSignedOut }: PageProps) {
  const today = new Date().toISOString().slice(0, 10);
  const [site, setSite] = useState('');
  const [from, setFrom] = useState(new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  type Row = { at: string; site: string; bill: string; item: string; pence: number; reference: string | null; staff: string; paid: string | null };
  const list = useLoad(() => adminCall<{ lines: Row[] }>('GET', `/accommodation?from=${from}&to=${to}${site ? `&site=${site}` : ''}`), [site, from, to], onSignedOut);
  const rows = list.data?.lines ?? [];
  const holds = useLoad(() => adminCall<{ holds: { id: string; site: string; room: string; guest: string; held: number; expires_at: string; status: string; opened: string }[] }>('GET', '/holds'), [], onSignedOut);
  const total = rows.reduce((n, r) => n + r.pence, 0);
  const elsewhere = rows.filter((r) => (r.paid ?? '').startsWith('Paid elsewhere')).reduce((n, r) => n + r.pence, 0);
  return (
    <section>
      <div className="bo-head"><h1>Accommodation</h1>
        <span className="bo-row-actions"><SiteSelect sites={sites} value={site} onChange={setSite} />
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} /></span>
      </div>
      <p className="bo-muted">Every room charge rung on the tills, with its booking reference and how it was paid. Check these against eviivo's takings for the same days; "paid elsewhere" should match Booking.com, Expedia and eviivo online payouts.</p>
      {list.error && <div className="bo-error">{list.error}</div>}
      <div className="bo-tiles">
        <div className="bo-tile"><span>Rung on the tills</span><b>{pounds(total)}</b></div>
        <div className="bo-tile"><span>Paid elsewhere</span><b>{pounds(elsewhere)}</b></div>
        <div className="bo-tile"><span>Paid at the till</span><b>{pounds(total - elsewhere)}</b></div>
      </div>
      <h2>Card holds now</h2>
      <p className="bo-muted">Money held on guests' cards from check-in. Dojo lets a hold go after it expires (at most 6 days), so take payment before then.</p>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Room</th><th>Guest</th><th className="num">Held</th><th>Since</th><th>Expires</th></tr></thead>
        <tbody>{holds.data?.holds.map((h) => (
          <tr key={h.id}><td>{h.site}</td><td>{h.room}</td><td>{h.guest}</td><td className="num">{pounds(h.held)}</td><td>{when(h.opened)}</td>
            <td className={new Date(h.expires_at).getTime() - Date.now() < 86400000 ? 'bo-bad' : ''}>{when(h.expires_at)}</td></tr>
        ))}</tbody>
      </table>
      {holds.data?.holds.length === 0 && <p className="bo-muted">No cards held.</p>}
      <h2>Room charges rung on the tills</h2>
      <table className="bo-table">
        <thead><tr><th>When</th><th>Bill</th><th>Item</th><th>Reference</th><th className="num">Amount</th><th>Paid</th><th>Staff</th></tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i}><td>{when(r.at)}</td><td>{r.bill}</td><td>{r.item}</td><td>{r.reference ?? ''}</td><td className="num">{pounds(r.pence)}</td><td>{r.paid ?? 'Not paid yet'}</td><td>{r.staff}</td></tr>
        ))}</tbody>
      </table>
      {rows.length === 0 && <p className="bo-muted">Nothing in these dates.</p>}
    </section>
  );
}
