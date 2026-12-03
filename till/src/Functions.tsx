import { useEffect, useMemo, useState } from 'react';
import {
  api, canApprove, money, REFUSAL_REASONS, tableName,
  type ItemLimit, type Me, type MenuItem, type ModifierGroup, type Order, type OrderSummary,
} from './api';
import { PinPad } from './PinPad';

export type FunctionId =
  | 'tables' | 'bills' | 'soldout' | 'allergens' | 'clock' | 'cash' | 'nosale' | 'refusal' | 'reports'
  | 'allergy' | 'split' | 'moveitems' | 'join' | 'handover' | 'takeaway' | 'leat' | 'checkin' | 'addhold' | 'releasehold';

/** One screen for the everyday tasks, so nobody hunts through menus. */
export function FunctionsMenu({ me, order, onPick, onClose }: {
  me: Me; order: Order | null; onPick: (f: FunctionId) => void; onClose: () => void;
}) {
  const sup = canApprove(me.staff.role);
  const tile = (id: FunctionId, label: string, sub?: string, show = true, disabled = false) => show && (
    <button key={id} className="fn-tile" disabled={disabled} onClick={() => onPick(id)}>
      <span className="fn-label">{label}</span>{sub && <span className="fn-sub">{sub}</span>}
    </button>
  );
  const open = order?.status === 'open';
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog functions" onClick={(e) => e.stopPropagation()}>
        <div className="pin-title">Functions</div>
        {order && <>
          <div className="side-head">This bill · {tableName(order.table_label, order.order_type)}</div>
          <div className="fn-grid">
            {tile('allergy', 'Allergy', order.allergies?.length ? order.allergies.join(', ') : 'Tag a guest allergy', true, !open)}
            {tile('split', 'Split bill', 'By item, seat or equally', true, !open || order.due_pence - order.paid_pence <= 0)}
            {tile('moveitems', 'Move items', 'To another table', true, !open)}
            {tile('join', 'Join tables', 'Bring another bill onto this one', order.order_type === 'table', !open)}
            {tile('leat', 'Leat', order.leat_contact_label ?? 'Guest, rewards, vouchers', !!me.leat && !order.training, !open && !order.leat_contact_uuid)}
            {tile('addhold', 'Hold card', 'Pre-authorise for the stay', order.order_type === 'room' && !!me.card?.available && !order.training && !['started', 'signature', 'held'].includes(order.hold?.status ?? ''), !open)}
            {tile('releasehold', 'Let card hold go', 'Manager', order.order_type === 'room' && order.hold?.status === 'held', !open)}
            {tile('handover', 'Hand over', order.server_name ? `Now: ${order.server_name}` : 'To another server', true, !open)}
          </div>
        </>}
        <div className="side-head">Till</div>
        <div className="fn-grid">
          {tile('tables', 'Tables')}
          {tile('takeaway', 'New takeaway')}
          {tile('checkin', 'Check in', 'Room bill and card hold')}
          {tile('soldout', 'Sold out', 'Mark items off or set counts')}
          {tile('allergens', 'Allergen finder')}
          {tile('refusal', 'Refused sale', 'Refusals register')}
          {tile('clock', 'Clock in / out')}
          {tile('cash', 'Cash', 'Float, lifts, paid outs')}
          {tile('nosale', 'No sale', 'Open the drawer')}
          {tile('bills', 'Bills', 'Reprint, refund, reopen', sup)}
          {tile('reports', 'Reports', 'X and Z reads', sup)}
        </div>
        <button className="btn wide" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

/** Choosing options for an item: cooking, sauces, sides. Required choices must be made. */
export function OptionsPicker({ item, groups, onAdd, onCancel }: {
  item: MenuItem; groups: ModifierGroup[]; onAdd: (ids: number[]) => void; onCancel: () => void;
}) {
  const mine = (item.modifier_groups ?? []).map((id) => groups.find((g) => g.id === id)).filter(Boolean) as ModifierGroup[];
  const [chosen, setChosen] = useState<Record<number, number[]>>({});
  const toggle = (g: ModifierGroup, id: number) => setChosen((c) => {
    const cur = c[g.id] ?? [];
    if (cur.includes(id)) return { ...c, [g.id]: cur.filter((x) => x !== id) };
    if (g.max_choices === 1) return { ...c, [g.id]: [id] };
    if (cur.length >= g.max_choices) return c;
    return { ...c, [g.id]: [...cur, id] };
  });
  const ready = mine.every((g) => (chosen[g.id]?.length ?? 0) >= g.min_choices);
  const extra = mine.flatMap((g) => g.options.filter((o) => chosen[g.id]?.includes(o.id))).reduce((s, o) => s + o.price_pence, 0);
  return (
    <div className="overlay">
      <div className="dialog options">
        <div className="pin-title">{item.name}</div>
        {mine.map((g) => (
          <div key={g.id}>
            <div className="side-head">{g.name} <span className="muted small">
              {g.min_choices > 0 ? (g.max_choices === 1 ? 'choose one' : `choose ${g.min_choices}–${g.max_choices}`) : g.max_choices === 1 ? 'optional' : `up to ${g.max_choices}`}
            </span></div>
            <div className="chips">
              {g.options.map((o) => (
                <button key={o.id} className={`chip big-chip ${chosen[g.id]?.includes(o.id) ? 'on' : ''}`} onClick={() => toggle(g, o.id)}>
                  {o.name}{o.price_pence > 0 ? ` +${money(o.price_pence)}` : ''}
                </button>
              ))}
            </div>
          </div>
        ))}
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Cancel</button>
          <button className="btn primary wide" disabled={!ready} onClick={() => onAdd(mine.flatMap((g) => chosen[g.id] ?? []))}>
            Add {money(item.price_pence + extra)}
          </button>
        </div>
      </div>
    </div>
  );
}

const ALLERGENS_14 = ['Celery', 'Gluten', 'Crustaceans', 'Eggs', 'Fish', 'Lupin', 'Milk', 'Molluscs', 'Mustard', 'Nuts', 'Peanuts', 'Sesame', 'Soya', 'Sulphites'];

/** Tag a guest's allergy on the bill: the kitchen ticket shows it, and the till warns on items that contain it. */
export function AllergyTags({ order, menu, error, onSave, onCancel }: {
  order: Order; menu: MenuItem[]; error: string | null; onSave: (list: string[]) => void; onCancel: () => void;
}) {
  // The names IndiCater uses on this menu, plus the 14 by their usual names.
  const names = useMemo(() => [...new Set([...menu.flatMap((i) => [...(i.allergens?.contains ?? []), ...(i.allergens?.may_contain ?? [])]), ...ALLERGENS_14])]
    .sort((a, b) => a.localeCompare(b)), [menu]);
  const [on, setOn] = useState<string[]>(order.allergies ?? []);
  const flip = (a: string) => setOn((x) => (x.includes(a) ? x.filter((y) => y !== a) : [...x, a].slice(0, 14)));
  const hit = order.lines.filter((l) => l.status === 'active' && containsAny(menu.find((i) => i.plu === l.plu), on).length > 0);
  return (
    <div className="overlay">
      <div className="dialog allergy">
        <div className="pin-title">Guest allergy</div>
        <div className="pin-hint">Printed in bold at the top of every kitchen and bar ticket. The till warns before adding anything that contains it.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="chips">
          {names.map((a) => <button key={a} className={`chip big-chip ${on.includes(a) ? 'on danger-chip' : ''}`} onClick={() => flip(a)}>{a}</button>)}
        </div>
        {hit.length > 0 && <div className="pin-error">Already on the bill and contains it: {hit.map((l) => l.name).join(', ')}</div>}
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Cancel</button>
          <button className="btn primary wide" onClick={() => onSave(on)}>Save</button>
        </div>
      </div>
    </div>
  );
}

export function containsAny(item: MenuItem | undefined, tags: string[]) {
  if (!item?.allergens || tags.length === 0) return [];
  const t = new Set(tags.map((x) => x.toLowerCase()));
  return [...new Set([...item.allergens.contains, ...item.allergens.may_contain].filter((a) => t.has(a.toLowerCase())))];
}

/** Paying part of the bill: one guest's items, one seat, or an equal share. */
export function SplitBill({ order, onPay, onCancel }: {
  order: Order; onPay: (amountPence: number, lineIds: string[]) => void; onCancel: () => void;
}) {
  const left = order.due_pence - order.paid_pence;
  const live = order.lines.filter((l) => l.status === 'active' && !l.split_paid_at);
  const [mode, setMode] = useState<'items' | 'equal'>('items');
  const [picked, setPicked] = useState<string[]>([]);
  const [ways, setWays] = useState(Math.max(2, order.covers ?? 2));
  const seats = [...new Set(live.map((l) => l.seat).filter((s): s is number => !!s))].sort((a, b) => a - b);
  // Each item's share: what it costs after discounts, plus service charge on it.
  const share = (id: string) => {
    const l = order.lines.find((x) => x.id === id)!;
    const net = l.net_pence ?? l.line_total_pence;
    return net + (l.service_charge_exempt ? 0 : Math.round(net * order.service_charge_bp / 10000));
  };
  const itemsAmount = Math.min(left, picked.reduce((s, id) => s + share(id), 0));
  const equal = Math.ceil(left / ways);
  return (
    <div className="overlay">
      <div className="dialog split">
        <div className="pin-title">Split bill · {money(left)} left to pay</div>
        <div className="seg">
          <button className={`seg-btn ${mode === 'items' ? 'on' : ''}`} onClick={() => setMode('items')}>By item or seat</button>
          <button className={`seg-btn ${mode === 'equal' ? 'on' : ''}`} onClick={() => setMode('equal')}>Equally</button>
        </div>
        {mode === 'items' ? <>
          {seats.length > 0 && <div className="chips">
            {seats.map((s) => <button key={s} className="chip" onClick={() => setPicked(live.filter((l) => l.seat === s).map((l) => l.id))}>Seat {s}</button>)}
          </div>}
          <div className="split-list">
            {live.map((l) => (
              <button key={l.id} className={`split-row ${picked.includes(l.id) ? 'on' : ''}`}
                onClick={() => setPicked((p) => (p.includes(l.id) ? p.filter((x) => x !== l.id) : [...p, l.id]))}>
                <span>{l.qty} × {l.name}{l.seat ? <span className="muted small"> · seat {l.seat}</span> : null}</span>
                <span>{money(share(l.id))}</span>
              </button>
            ))}
            {live.length === 0 && <div className="muted">Every item has been paid for separately.</div>}
          </div>
          <div className="muted small">Includes service charge on the items. Paid items are ticked off for the next guest.</div>
          <div className="row-btns">
            <button className="btn wide" onClick={onCancel}>Back</button>
            <button className="btn primary wide" disabled={itemsAmount <= 0} onClick={() => onPay(itemsAmount, picked)}>Pay {money(itemsAmount)}</button>
          </div>
        </> : <>
          <div className="stepper">
            <button className="key" onClick={() => setWays((w) => Math.max(2, w - 1))}>−</button>
            <span className="tendered">{ways} ways · {money(equal)} each</span>
            <button className="key" onClick={() => setWays((w) => Math.min(30, w + 1))}>+</button>
          </div>
          <div className="muted small">The last share is whatever is left, so the bill comes out exact.</div>
          <div className="row-btns">
            <button className="btn wide" onClick={onCancel}>Back</button>
            <button className="btn primary wide" disabled={left <= 0} onClick={() => onPay(Math.min(equal, left), [])}>Pay one share {money(Math.min(equal, left))}</button>
          </div>
        </>}
      </div>
    </div>
  );
}

/** Move some items to another table's bill (opening one there if needed). */
export function MoveItems({ order, open, error, onMove, onCancel }: {
  order: Order; open: OrderSummary[]; error: string | null;
  onMove: (lineIds: string[], to: { toOrderId: string } | { toTable: string }) => void; onCancel: () => void;
}) {
  const live = order.lines.filter((l) => l.status === 'active');
  const [picked, setPicked] = useState<string[]>([]);
  const [table, setTable] = useState('');
  const others = open.filter((o) => o.id !== order.id);
  return (
    <div className="overlay">
      <div className="dialog split">
        <div className="pin-title">Move items</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="split-list">
          {live.map((l) => (
            <button key={l.id} className={`split-row ${picked.includes(l.id) ? 'on' : ''}`}
              onClick={() => setPicked((p) => (p.includes(l.id) ? p.filter((x) => x !== l.id) : [...p, l.id]))}>
              <span>{l.qty} × {l.name}</span><span>{money(l.line_total_pence)}</span>
            </button>
          ))}
        </div>
        <div className="side-head">To</div>
        <div className="chips">
          {others.map((o) => (
            <button key={o.id} className="chip big-chip" disabled={!picked.length} onClick={() => onMove(picked, { toOrderId: o.id })}>
              {tableName(o.table_label, o.order_type)}
            </button>
          ))}
        </div>
        <form className="row-btns" onSubmit={(e) => { e.preventDefault(); if (table.trim() && picked.length) onMove(picked, { toTable: table.trim() }); }}>
          <input className="code small-input" placeholder="Or a table number" value={table} maxLength={20} onChange={(e) => setTable(e.target.value)} />
          <button className="btn primary" disabled={!table.trim() || !picked.length}>Move</button>
        </form>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Join tables: another table's whole bill comes onto this one. */
export function JoinTables({ order, open, error, onJoin, onCancel }: {
  order: Order; open: OrderSummary[]; error: string | null; onJoin: (fromId: string) => void; onCancel: () => void;
}) {
  const others = open.filter((o) => o.id !== order.id && o.order_type === 'table');
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Join a table onto {tableName(order.table_label, order.order_type)}</div>
        <div className="pin-hint">Everything on the other bill moves here, its guests are added and its bill closes. It must not have any payments yet.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="chips">
          {others.map((o) => <button key={o.id} className="chip big-chip" onClick={() => onJoin(o.id)}>{tableName(o.table_label, o.order_type)} · {money(o.due_pence)}</button>)}
          {others.length === 0 && <div className="muted">No other table has an open bill.</div>}
        </div>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export function HandOver({ order, error, onPick, onCancel }: {
  order: Order; error: string | null; onPick: (staffId: number) => void; onCancel: () => void;
}) {
  const [staff, setStaff] = useState<{ id: number; name: string }[] | null>(null);
  useEffect(() => { api.staffHere().then((r) => setStaff(r.staff), () => setStaff([])); }, []);
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Hand {tableName(order.table_label, order.order_type)} to</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="chips">
          {staff?.filter((s) => s.id !== order.server_id).map((s) => <button key={s.id} className="chip big-chip" onClick={() => onPick(s.id)}>{s.name}</button>)}
          {staff === null && <div className="muted">Loading…</div>}
        </div>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Mark items sold out (86), set how many are left, or put them back on. */
export function SoldOut({ menu, onClose, onChanged }: { menu: MenuItem[]; onClose: () => void; onChanged: () => void }) {
  const [limits, setLimits] = useState<ItemLimit[] | null>(null);
  const [q, setQ] = useState('');
  const [item, setItem] = useState<MenuItem | null>(null);
  const [count, setCount] = useState('');
  const [keepOff, setKeepOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.limits().then((r) => setLimits(r.limits), (e: Error) => setError(e.message));
  useEffect(() => { load(); }, []);
  const act = async (p: Parameters<typeof api.setLimit>[0]) => {
    setError(null);
    try { await api.setLimit(p); setItem(null); setCount(''); setKeepOff(false); await load(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); }
  };
  const matches = q.trim().length >= 2 ? menu.filter((i) => i.name.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 12) : [];
  return (
    <div className="overlay">
      <div className="dialog soldout">
        <div className="pin-title">Sold out</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        {item ? (
          <>
            <div className="side-head">{item.name}</div>
            <button className="btn primary wide" onClick={() => act({ plu: item.plu, action: 'sold_out', keepOff })}>Sold out</button>
            <div className="row-btns">
              <input className="code small-input" inputMode="numeric" placeholder="How many left?" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, '').slice(0, 4))} />
              <button className="btn" disabled={!count} onClick={() => act({ plu: item.plu, action: 'count', remaining: Number(count), keepOff })}>Set count</button>
            </div>
            <label className="check"><input type="checkbox" checked={keepOff} onChange={(e) => setKeepOff(e.target.checked)} /> Keep it until someone puts it back on (otherwise it comes back tomorrow)</label>
            <button className="btn wide" onClick={() => setItem(null)}>Back</button>
          </>
        ) : (
          <>
            <input className="code small-input" placeholder="Find an item" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="chips">{matches.map((i) => <button key={i.plu} className="chip big-chip" onClick={() => setItem(i)}>{i.name}</button>)}</div>
            <div className="side-head">Off or counted now</div>
            <div className="split-list">
              {limits?.length === 0 && <div className="muted">Nothing is sold out.</div>}
              {limits?.map((l) => (
                <div key={l.plu} className="split-row">
                  <span>{l.name} <span className="muted small">{l.remaining === null ? 'sold out' : `${l.remaining} left`}{l.until_date ? '' : ' · kept off'} · {l.set_by}</span></span>
                  <button className="btn" onClick={() => act({ plu: l.plu, action: 'back_on' })}>Back on</button>
                </div>
              ))}
            </div>
            <button className="btn wide" onClick={onClose}>Close</button>
          </>
        )}
      </div>
    </div>
  );
}

/** The refusals register: record a refused sale. */
export function Refusal({ error, onSave, onCancel }: { error: string | null; onSave: (reason: string, note?: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState('');
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Refused sale</div>
        <div className="pin-hint">Recorded in the site's refusals register with your name and the time.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <input className="code small-input" placeholder="Note (optional), e.g. description" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        <div className="reasons">
          {REFUSAL_REASONS.map((r) => <button key={r.id} className="btn wide" onClick={() => onSave(r.id, note.trim() || undefined)}>{r.label}</button>)}
        </div>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Challenge 25: asked once per bill, the first time alcohol goes on. */
export function Challenge25({ name, onOk, onRefuse, onCancel }: { name: string; onOk: () => void; onRefuse: () => void; onCancel: () => void }) {
  return (
    <div className="overlay">
      <div className="dialog centre-text">
        <div className="pin-title">Challenge 25</div>
        <div className="pin-hint">{name} is alcohol. If the guest looks under 25, ask for ID.</div>
        <button className="btn primary wide big-btn" onClick={onOk}>Over 25, or ID checked</button>
        <div className="row-btns">
          <button className="btn wide danger" onClick={onRefuse}>Refuse the sale</button>
          <button className="btn wide" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/** Alcohol outside licensed hours: blocked unless a manager allows it for this bill. */
export function LicenceBlock({ me, name, error, onAllow, onCancel }: {
  me: Me; name: string; error: string | null; onAllow: (reason: string, pin?: string) => void; onCancel: () => void;
}) {
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  const [reason, setReason] = useState<string | null>(null);
  if (reason && !manager) {
    return <div className="overlay"><div className="dialog">
      <PinPad title="Manager PIN" hint={`Allow alcohol on this bill: ${reason}`} error={error} onSubmit={(pin) => onAllow(reason, pin)} onCancel={onCancel} />
    </div></div>;
  }
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Outside licensed hours</div>
        <div className="pin-hint">{name} can't be sold now. A manager can allow alcohol on this bill only, with a reason. It is recorded in the journal.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="reasons">
          {['Private function (licence extension)', 'Residents (hotel guests)', 'Temporary event notice'].map((r) =>
            <button key={r} className="btn wide" onClick={() => (manager ? onAllow(r) : setReason(r))}>{r}</button>)}
        </div>
        <button className="btn wide" onClick={onCancel}>Don't add it</button>
      </div>
    </div>
  );
}

export function EmailReceipt({ error, busy, onSend, onCancel }: { error: string | null; busy: boolean; onSend: (email: string) => void; onCancel: () => void }) {
  const [email, setEmail] = useState('');
  const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Email the receipt</div>
        <div className="pin-hint">The address is used once to send this receipt. It is not kept or added to any mailing list.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <form onSubmit={(e) => { e.preventDefault(); if (ok) onSend(email.trim()); }}>
          <input className="code small-input" type="email" autoComplete="off" placeholder="name@example.com" value={email} maxLength={120} onChange={(e) => setEmail(e.target.value)} autoFocus />
          <div className="row-btns">
            <button type="button" className="btn wide" onClick={onCancel}>Cancel</button>
            <button className="btn primary wide" disabled={!ok || busy}>Send</button>
          </div>
        </form>
      </div>
    </div>
  );
}

const REOPEN_REASONS = ['Item missed off the bill', 'Wrong payment type', 'Guest came back for more', 'Closed by mistake'];

/** Reopening a closed bill: a manager, and a reason. */
export function ReopenBill({ me, error, onReopen, onCancel }: { me: Me; error: string | null; onReopen: (reason: string, pin?: string) => void; onCancel: () => void }) {
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  const [reason, setReason] = useState<string | null>(null);
  if (reason && !manager) {
    return <div className="overlay"><div className="dialog">
      <PinPad title="Manager PIN" hint={`Reopen this bill: ${reason}`} error={error} onSubmit={(pin) => onReopen(reason, pin)} onCancel={onCancel} />
    </div></div>;
  }
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Reopen this bill?</div>
        <div className="pin-hint">Only bills since the last Z read, with no refunds. If the bill has gone to IndiCater, it is corrected there when you close it again. Recorded in the journal.</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="reasons">
          {REOPEN_REASONS.map((r) => <button key={r} className="btn wide" onClick={() => (manager ? onReopen(r) : setReason(r))}>{r}</button>)}
        </div>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
