import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api, canApprove, COURSES, money,
  type Line, type Me, type MenuItem, type Order, type OrderSummary,
} from './api';
import { PinPad } from './PinPad';

type Modal =
  | { kind: 'new' }
  | { kind: 'void'; line: Line }
  | { kind: 'pay' }
  | { kind: 'nosale' }
  | { kind: 'done'; change: number; total: number }
  | null;

const VOID_REASONS = ['Rung in twice', 'Customer changed mind', 'Wrong item', 'Item not available', 'Complaint'];

export function Till({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [order, setOrder] = useState<Order | null>(null);
  const [tab, setTab] = useState<MenuItem['course']>('drinks');
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  useEffect(() => setModalError(null), [modal]);

  const fail = (e: unknown) => setToast(e instanceof Error ? e.message : 'Something went wrong');
  const refreshOrders = useCallback(() => api.openOrders().then((r) => setOrders(r.orders)).catch(fail), []);

  useEffect(() => {
    api.menu().then((r) => {
      setMenu(r.items);
      const first = COURSES.find((c) => r.items.some((i) => i.course === c.id));
      if (first) setTab(first.id);
    }).catch(fail);
    refreshOrders();
  }, [refreshOrders]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(t);
  }, [toast]);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); } catch (e) { fail(e); } finally { setBusy(false); }
  };

  // Actions inside a dialog show their error in the dialog, so the person can correct it there.
  const runInModal = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setModalError(null);
    try { await fn(); } catch (e) { setModalError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };

  const add = (item: MenuItem) => run(async () => {
    let current = order;
    if (!current) current = await api.open('bar');
    setOrder(await api.addLine(current.id, item.plu, 1));
    if (!order) refreshOrders();
  });

  const pick = (id: string) => run(async () => setOrder(await api.order(id)));

  const remaining = order ? order.due_pence - order.paid_pence : 0;
  const tabs = COURSES.filter((c) => menu.some((i) => i.course === c.id));

  return (
    <div className="till">
      <header className="topbar">
        <div className="site">{me.site.name}</div>
        <div className="muted">{me.device.name}</div>
        <div className="spacer" />
        <button className="btn ghost" onClick={() => setModal({ kind: 'nosale' })}>No sale</button>
        <div className="who"><span className="avatar">{me.staff.name.slice(0, 1)}</span>{me.staff.name}<span className="role">{me.staff.role}</span></div>
        <button className="btn ghost" onClick={onSignOut}>Sign out</button>
      </header>

      <aside className="orders">
        <div className="side-head">Open bills</div>
        <button className="btn primary wide" onClick={() => setModal({ kind: 'new' })}>New table</button>
        <button className="btn wide" onClick={() => run(async () => { setOrder(await api.open('bar')); refreshOrders(); })}>Bar sale</button>
        <div className="order-list">
          {orders.map((o) => (
            <button key={o.id} className={`order-chip ${order?.id === o.id ? 'on' : ''}`} onClick={() => pick(o.id)}>
              <span>{o.table_label ? `Table ${o.table_label}` : o.order_type === 'bar' ? 'Bar' : 'Takeaway'}</span>
              <span className="muted">{money(o.due_pence - o.paid_pence)}</span>
            </button>
          ))}
          {orders.length === 0 && <div className="muted small">No open bills</div>}
        </div>
      </aside>

      <main className="products">
        <nav className="tabs">
          {tabs.map((c) => (
            <button key={c.id} className={`tab ${tab === c.id ? 'on' : ''}`} onClick={() => setTab(c.id)}>{c.label}</button>
          ))}
        </nav>
        <div className="grid">
          {menu.filter((i) => i.course === tab).map((i) => (
            <button key={i.plu} className="product" disabled={busy || order?.status === 'closed'} onClick={() => add(i)}>
              <span className="pname">{i.name}</span>
              <span className="pprice">{money(i.price_pence)}</span>
            </button>
          ))}
        </div>
      </main>

      <section className="basket">
        {order ? <Basket order={order} onVoid={(line) => setModal({ kind: 'void', line })} /> :
          <div className="empty">Pick a bill or tap a product to start a bar sale</div>}
        <div className="totals">
          <div className="row"><span>Total</span><span>{money(order?.due_pence ?? 0)}</span></div>
          {order && order.paid_pence > 0 && <div className="row muted"><span>Paid</span><span>{money(order.paid_pence)}</span></div>}
          <div className="row big"><span>To pay</span><span>{money(remaining)}</span></div>
        </div>
        <div className="actions">
          <button className="btn wide" disabled={!order} onClick={() => setOrder(null)}>Park</button>
          <button className="btn primary wide" disabled={!order || busy}
            onClick={() => (remaining === 0 ? run(async () => { const o = await api.close(order!.id); setOrder(null); refreshOrders(); setModal({ kind: 'done', change: 0, total: o.due_pence }); }) : setModal({ kind: 'pay' }))}>
            {remaining === 0 && order ? (order.due_pence === 0 ? 'Close empty bill' : 'Close bill') : `Pay ${money(remaining)}`}
          </button>
        </div>
      </section>

      {toast && <div className="toast" role="alert" onClick={() => setToast(null)}>{toast}</div>}

      {modal?.kind === 'new' && <NewTable openTables={orders} onCancel={() => setModal(null)} onOpen={(label) => run(async () => {
        // A table that already has a bill opens that bill rather than starting a second one.
        const existing = orders.find((o) => o.order_type === 'table' && o.table_label?.toLowerCase() === label.toLowerCase());
        setOrder(existing ? await api.order(existing.id) : await api.open('table', label));
        setModal(null);
        refreshOrders();
      })} />}

      {modal?.kind === 'void' && order && <VoidLine me={me} line={modal.line} error={modalError} onCancel={() => setModal(null)}
        onVoid={(reason, pin) => runInModal(async () => { setOrder(await api.voidLine(order.id, modal.line.id, reason, pin)); setModal(null); refreshOrders(); })} />}

      {modal?.kind === 'nosale' && <NoSale me={me} error={modalError} onCancel={() => setModal(null)}
        onConfirm={(reason, pin) => runInModal(async () => { await api.noSale(reason, pin); setModal(null); setToast('Drawer opened. Recorded in the journal.'); })} />}

      {modal?.kind === 'pay' && order && <Pay remaining={remaining} error={modalError} onCancel={() => setModal(null)}
        onPay={(p) => runInModal(async () => {
          let o = await api.pay(order.id, p);
          const change = (p.tenderedPence ?? p.amountPence) - p.amountPence;
          if (o.due_pence === o.paid_pence) {
            o = await api.close(o.id);
            setOrder(null);
            setModal({ kind: 'done', change, total: o.due_pence });
          } else {
            setOrder(o);
            setModal(null);
          }
          refreshOrders();
        })} />}

      {modal?.kind === 'done' && (
        <div className="overlay" onClick={() => setModal(null)}>
          <div className="dialog centre-text">
            <div className="pin-title">Bill closed</div>
            <div className="muted">Total {money(modal.total)}</div>
            {modal.change > 0 && <div className="change">Change {money(modal.change)}</div>}
            <button className="btn primary wide" onClick={() => setModal(null)}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Basket({ order, onVoid }: { order: Order; onVoid: (l: Line) => void }) {
  const groups = useMemo(() => COURSES.map((c) => ({ ...c, lines: order.lines.filter((l) => l.course === c.id) }))
    .filter((g) => g.lines.length > 0), [order]);
  return (
    <div className="lines">
      <div className="basket-head">
        <span>{order.table_label ? `Table ${order.table_label}` : order.order_type === 'bar' ? 'Bar sale' : 'Takeaway'}</span>
        <span className="muted small">{order.lines.filter((l) => l.status === 'active').length} items</span>
      </div>
      {groups.map((g) => (
        <div key={g.id}>
          <div className="course">{g.label}</div>
          {g.lines.map((l) => (
            <div key={l.id} className={`line ${l.status === 'voided' ? 'voided' : ''}`}>
              <span className="qty">{l.qty}</span>
              <span className="lname">{l.name}{l.note && <span className="note">{l.note}</span>}
                {l.status === 'voided' && <span className="note">Void: {l.void_reason}</span>}</span>
              <span className="lprice">{money(l.line_total_pence)}</span>
              {l.status === 'active' && order.status === 'open' &&
                <button className="x" aria-label={`Void ${l.name}`} onClick={() => onVoid(l)}>✕</button>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function NewTable({ openTables, onOpen, onCancel }: { openTables: OrderSummary[]; onOpen: (label: string) => void; onCancel: () => void }) {
  const isOpen = (t: string) => openTables.some((o) => o.order_type === 'table' && o.table_label?.toLowerCase() === t.toLowerCase());
  const [label, setLabel] = useState('');
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Which table?</div>
        <div className="pin-hint">Highlighted tables already have a bill. Tapping one opens it.</div>
        <div className="table-keys">
          {Array.from({ length: 20 }, (_, i) => String(i + 1)).map((t) => (
            <button key={t} className={`key ${isOpen(t) ? 'key-busy' : ''}`} onClick={() => onOpen(t)}>{t}</button>
          ))}
        </div>
        <input className="code small-input" placeholder="Other, e.g. Garden 3" value={label} maxLength={20}
          onChange={(e) => setLabel(e.target.value)} />
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Cancel</button>
          <button className="btn primary wide" disabled={!label.trim()} onClick={() => onOpen(label.trim())}>Open</button>
        </div>
      </div>
    </div>
  );
}

function ReasonThenApproval({ me, title, reasons, error, onConfirm, onCancel }: {
  me: Me; title: string; reasons: string[]; error: string | null;
  onConfirm: (reason: string, approverPin?: string) => void; onCancel: () => void;
}) {
  const [reason, setReason] = useState<string | null>(null);
  if (reason && !canApprove(me.staff.role)) {
    return (
      <div className="overlay">
        <div className="dialog">
          <PinPad title="Supervisor or manager PIN" hint={`${title}: ${reason}`} error={error} onSubmit={(pin) => onConfirm(reason, pin)} onCancel={onCancel} />
        </div>
      </div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">{title}</div>
        <div className="pin-hint">Choose a reason. {canApprove(me.staff.role) ? 'This is recorded under your name.' : 'A supervisor or manager will need to approve.'}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="reasons">
          {reasons.map((r) => <button key={r} className="btn wide" onClick={() => (canApprove(me.staff.role) ? onConfirm(r) : setReason(r))}>{r}</button>)}
        </div>
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function VoidLine({ me, line, error, onVoid, onCancel }: { me: Me; line: Line; error: string | null; onVoid: (reason: string, pin?: string) => void; onCancel: () => void }) {
  return <ReasonThenApproval me={me} error={error} title={`Void ${line.qty} × ${line.name}`} reasons={VOID_REASONS} onConfirm={onVoid} onCancel={onCancel} />;
}

function NoSale({ me, error, onConfirm, onCancel }: { me: Me; error: string | null; onConfirm: (reason: string, pin?: string) => void; onCancel: () => void }) {
  return <ReasonThenApproval me={me} error={error} title="Open drawer, no sale" reasons={['Change for float', 'Cash lift', 'Petty cash', 'Till check']} onConfirm={onConfirm} onCancel={onCancel} />;
}

function Pay({ remaining, error, onPay, onCancel }: {
  remaining: number; error: string | null; onCancel: () => void;
  onPay: (p: { tender: 'cash' | 'card'; amountPence: number; tenderedPence?: number; providerRef?: string }) => void;
}) {
  const [entry, setEntry] = useState('');
  const tendered = entry ? Number(entry) : 0;
  const notes = [500, 1000, 2000, 5000].filter((n) => n >= remaining).slice(0, 3);
  const cash = (t: number) => onPay({ tender: 'cash', amountPence: Math.min(t, remaining), tenderedPence: t });
  return (
    <div className="overlay">
      <div className="dialog pay">
        <div className="pin-title">To pay {money(remaining)}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="pay-cols">
          <div>
            <div className="side-head">Card</div>
            <button className="btn wide big-btn" disabled title="Connects when the Dojo integration is built">Send to card machine</button>
            {import.meta.env.DEV && (
              <button className="btn wide" onClick={() => onPay({ tender: 'card', amountPence: remaining, providerRef: `test_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}` })}>
                Test card (development only)
              </button>
            )}
            <div className="muted small">Card payments count only once Dojo confirms them.</div>
          </div>
          <div>
            <div className="side-head">Cash</div>
            <button className="btn primary wide" onClick={() => cash(remaining)}>Exact {money(remaining)}</button>
            <div className="row-btns">{notes.map((n) => <button key={n} className="btn wide" onClick={() => cash(n)}>{money(n)}</button>)}</div>
            <div className="tendered">Tendered {money(tendered)}</div>
            <div className="keys small-keys">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
                <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7)))}>{k}</button>
              ))}
            </div>
            <button className="btn primary wide" disabled={tendered <= 0} onClick={() => cash(tendered)}>
              {tendered >= remaining ? `Take ${money(tendered)}, change ${money(tendered - remaining)}` : `Take ${money(tendered)} part payment`}
            </button>
          </div>
        </div>
        <button className="btn wide" onClick={onCancel}>Back</button>
      </div>
    </div>
  );
}
