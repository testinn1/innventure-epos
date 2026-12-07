import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, canApprove, COURSES, courseLabel, money, notesFor, PAID_VIA, printWarning, tableName, tenderName,
  type PrinterStatus, type ItemLimit, type Menu, type ModifierGroup,
  type Course, type FoodCourse, type GiveBackResult, type Line, type Me, type MenuItem, type Order, type OrderSummary,
} from './api';
import { PinPad } from './PinPad';
import { Reports } from './Reports';
import { CardWait } from './CardWait';
import { RecentBills } from './RecentBills';
import { Cash } from './Cash';
import { Clock } from './Clock';
import { TablePlan } from './TablePlan';
import { AllergenInfo, AllergenFinder } from './Allergens';
import type { LinkStatus, MenuLayout } from './api';
import { Discount, RemoveDiscount } from './Discount';
import {
  AllergyTags, Challenge25, containsAny, EmailReceipt, FunctionsMenu, HandOver, JoinTables, LicenceBlock, MoveItems,
  OptionsPicker, Refusal, SoldOut, SplitBill, type FunctionId,
} from './Functions';
import type { CardAttempt, Order as OrderT } from './api';
import { LeatPanel, LeatPay } from './Leat';
import { AddHold, ChargeToRoom, CheckIn, HoldTag, HoldWait, ReleaseHold, RoomCharges } from './Rooms';

type Modal =
  | { kind: 'new' }
  | { kind: 'void'; line: Line }
  | { kind: 'giveback' }
  | { kind: 'line'; line: Line }
  | { kind: 'service' }
  | { kind: 'away' }
  | { kind: 'pay' }
  | { kind: 'card'; attempt: CardAttempt }
  | { kind: 'nosale' }
  | { kind: 'recent' }
  | { kind: 'discount' }
  | { kind: 'cash' }
  | { kind: 'clock' }
  | { kind: 'allergens' }
  | { kind: 'weigh'; item: MenuItem }
  | { kind: 'rescan'; code: string; name: string }
  | { kind: 'plan' }
  | { kind: 'move' }
  | { kind: 'undiscount'; id: string }
  | { kind: 'done'; change: number; total: number; orderId: string }
  | { kind: 'reports' }
  | { kind: 'functions' }
  | { kind: 'options'; item: MenuItem }
  | { kind: 'allergy' }
  | { kind: 'allergywarn'; item: MenuItem; extra: Extra; hit: string[] }
  | { kind: 'split' }
  | { kind: 'moveitems' }
  | { kind: 'join' }
  | { kind: 'handover' }
  | { kind: 'soldout' }
  | { kind: 'refusal' }
  | { kind: 'c25'; item: MenuItem; extra: Extra }
  | { kind: 'licence'; item: MenuItem; extra: Extra }
  | { kind: 'email'; orderId: string }
  | { kind: 'leat' }
  | { kind: 'openprice'; item: MenuItem }
  | { kind: 'checkin' }
  | { kind: 'holdwait'; hold: import('./api').CardHold }
  | { kind: 'addhold' }
  | { kind: 'releasehold' }
  | { kind: 'manualcard'; amount: number }
  | { kind: 'chargeroom' }
  | { kind: 'elsewhere' }
  | { kind: 'leatpay' }
  | null;

/** What else goes with an item when it is added: chosen options, or a typed weight. */
interface Extra { mods?: number[]; grams?: number; pricePence?: number; note?: string }

interface Tile { key: string; name: string; items: MenuItem[] }

/** One button per drink or dish; its sizes (125ml, 175ml, Bottle...) share it, cheapest first. */
function tiles(items: MenuItem[]): Tile[] {
  const by = new Map<string, Tile>();
  for (const i of items) {
    const key = i.measure ? i.group_key : `p${i.plu}`;
    const t = by.get(key) ?? { key, name: i.base_name, items: [] };
    t.items.push(i);
    by.set(key, t);
  }
  return [...by.values()]
    .map((t) => ({ ...t, items: t.items.sort((a, b) => a.price_pence - b.price_pence) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const SERVICE_REASONS = ['Guest asked to remove it', 'Slow service', 'Complaint', 'Staff or family'];
const VOID_REASONS = ['Rung in twice', 'Customer changed mind', 'Wrong item', 'Item not available', 'Complaint'];

export function Till({ me: signedIn, onSignOut }: { me: Me; onSignOut: () => void }) {
  // Whether this till's server can reach the internet. When it cannot (a site server with the
  // line down), what needs the internet is hidden and card payments are taken on the card
  // machine by itself, then recorded by a manager.
  const [link, setLink] = useState<LinkStatus | null>(null);
  useEffect(() => {
    const check = () => api.status().then(setLink).catch(() => {});
    check();
    const t = window.setInterval(check, 5000);
    return () => window.clearInterval(t);
  }, []);
  const offline = link?.online === false;
  const me: Me = offline ? { ...signedIn, leat: false, email: false, card: signedIn.card ? { ...signedIn.card, available: false } : undefined } : signedIn;
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [layout, setLayout] = useState<MenuLayout | null>(null);
  const [groups, setGroups] = useState<ModifierGroup[]>([]);
  const [notes, setNotes] = useState<Menu['notes']>([]);
  const [limits, setLimits] = useState<ItemLimit[]>([]);
  const [alcoholNow, setAlcoholNow] = useState(true);
  // Paying part of a bill: the amount, and which items it covers (to tick them off after).
  const [split, setSplit] = useState<{ amount: number; lineIds: string[] } | null>(null);
  const [page, setPage] = useState(0);
  const [hasPlan, setHasPlan] = useState(false);
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [order, setOrder] = useState<Order | null>(null);
  const [tab, setTab] = useState<string>('Food');
  const [category, setCategory] = useState<string | null>(null);
  const [sizes, setSizes] = useState<Tile | null>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [toastOk, setToastOk] = useState<string | null>(null);
  useEffect(() => {
    if (!toastOk) return;
    const t = window.setTimeout(() => setToastOk(null), 3000);
    return () => window.clearTimeout(t);
  }, [toastOk]);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [printStatus, setPrintStatus] = useState<PrinterStatus | null>(null);
  useEffect(() => {
    const check = () => api.printerStatus().then(setPrintStatus).catch(() => {});
    check();
    const t = window.setInterval(check, 15000);
    return () => window.clearInterval(t);
  }, []);
  const printProblem = printWarning(printStatus);
  useEffect(() => setModalError(null), [modal]);

  const fail = (e: unknown) => setToast(e instanceof Error ? e.message : 'Something went wrong');
  const refreshOrders = useCallback(() => api.openOrders().then((r) => setOrders(r.orders)).catch(fail), []);

  useEffect(() => {
    api.tables().then((p) => setHasPlan(p.tables.length > 0)).catch(() => {});
    api.menu().then((r) => {
      setMenu(r.items);
      setLayout(r.layout);
      setGroups(r.modifierGroups ?? []);
      setNotes(r.notes ?? []);
      setLimits(r.limits ?? []);
      setAlcoholNow(r.alcoholAllowedNow ?? true);
      const first = TOP_LEVELS.find((t) => r.items.some((i) => topLevel(i) === t));
      if (first) setTab(first);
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

  // After money is given back: say where it went, or that the card refund failed.
  const afterGiveBack = (r: GiveBackResult) => {
    if (r.notice) { setToast(r.notice); return; }
    const cash = r.givenBack.filter((g) => g.tender === 'cash').reduce((a, g) => a + g.amountPence, 0);
    const other = r.givenBack.filter((g) => g.tender !== 'cash');
    setToastOk([cash ? `Give the customer ${money(cash)} cash from the drawer` : '', ...other.map((g) => g.tender === 'card_manual' ? `Refund ${money(g.amountPence)} on the card machine by hand` : `${money(g.amountPence)} back to the ${tenderName(g.tender).toLowerCase()}`)].filter(Boolean).join('. '));
  };

  // After any payment: close the bill if it is fully paid, otherwise go back to it.
  const afterPayment = async (paid: OrderT, change: number) => {
    let o = paid;
    if (split?.lineIds.length) o = await api.splitPaid(o.id, split.lineIds).catch(() => o);
    setSplit(null);
    if (o.due_pence === o.paid_pence) {
      o = await api.close(o.id);
      setOrder(null);
      setModal({ kind: 'done', change, total: o.due_pence, orderId: o.id });
    } else {
      setOrder(o);
      setModal(null);
    }
    refreshOrders();
  };

  const limitOf = (plu: number) => limits.find((l) => l.plu === plu);
  const refreshLimits = () => api.limits().then((r) => setLimits(r.limits)).catch(() => {});

  /** Adds an item to the bill (opening a bar sale if there is none), after the checks it needs. */
  const add = (item: MenuItem, extra: Extra = {}, passed: { allergy?: boolean; age?: boolean } = {}) => {
    const lim = limitOf(item.plu);
    if (lim && (lim.remaining === null || lim.remaining === 0)) { setToast(`${item.name} is sold out`); return; }
    if (item.sold_by_weight && !extra.grams) { setModal({ kind: 'weigh', item }); return; }
    if (item.open_price && !extra.pricePence) { setModal({ kind: 'openprice', item }); return; }
    if (item.modifier_groups?.length && !extra.mods) { setModal({ kind: 'options', item }); return; }
    if (!passed.allergy && order?.allergies?.length) {
      const hit = containsAny(item, order.allergies);
      if (hit.length) { setModal({ kind: 'allergywarn', item, extra, hit }); return; }
    }
    if (item.alcohol) {
      if (!alcoholNow && !order?.licence_override_by) { setModal({ kind: 'licence', item, extra }); return; }
      if (me.site.challenge25 !== false && !order?.age_checked_by && !passed.age) { setModal({ kind: 'c25', item, extra }); return; }
    }
    run(() => addTo(order, item, extra));
  };
  const addTo = async (current: OrderT | null, item: MenuItem, extra: Extra) => {
    const o = current ?? await api.open('bar');
    setOrder(await api.addLine(o.id, item.plu, 1, extra.note, extra.grams, extra.mods, extra.pricePence));
    setModal(null);
    refreshOrders();
    if (limitOf(item.plu)) refreshLimits();
  };
  const addWeighed = (item: MenuItem, grams: number) => add(item, { grams });

  // Barcode scanners type the digits very fast and press Enter.
  const scanCode = (code: string, sure = false) => {
    const already = order?.lines.find((l) => l.status === 'active' && l.scan_code === code);
    if (already && !sure) { setModal({ kind: 'rescan', code, name: already.name }); return; }
    run(async () => {
      let current = order;
      if (!current) current = await api.open('bar');
      const r = await api.scan(current.id, code);
      setOrder(r);
      setModal(null);
      setToastOk(`${r.scanned.name}${r.scanned.grams ? ` ${(r.scanned.grams / 1000).toFixed(3)} kg` : ''} added`);
      refreshOrders();
    });
  };
  const scanRef = useRef(scanCode);
  scanRef.current = scanCode;
  useEffect(() => {
    let buf = '';
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      const now = performance.now();
      if (now - last > 80) buf = '';
      last = now;
      if (/^\d$/.test(e.key)) { buf += e.key; return; }
      if (e.key === 'Enter' && buf.length >= 8 && buf.length <= 14) {
        e.preventDefault();
        const code = buf; buf = '';
        scanRef.current(code);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pick = (id: string) => run(async () => setOrder(await api.order(id)));

  const remaining = order ? order.due_pence - order.paid_pence : 0;
  const unsent = order ? order.lines.filter((l) => l.status === 'active' && !l.sent_at).length : 0;
  // Top level Food, Drink, Accommodation; under each, the product's category (Large Plates, Red Wine, Soft Drinks...).
  const tabs = TOP_LEVELS.filter((t) => menu.some((i) => topLevel(i) === t));
  const categories = [...new Set(menu.filter((i) => topLevel(i) === tab).map((i) => i.category))];
  const activeCategory = category && categories.includes(category) ? category : categories[0] ?? null;

  return (
    <div className="till">
      <header className="topbar">
        <div className="site">{me.site.name}</div>
        <div className="muted">{me.device.name}</div>
        <div className="spacer" />
        {me.training && <span className="training-badge">TRAINING</span>}
        {me.staff.role !== 'team' && <button className="btn ghost" onClick={() => setModal({ kind: 'recent' })}>Bills</button>}
        <button className="btn ghost" onClick={() => setModal({ kind: 'allergens' })}>Allergens</button>
        <button className="btn ghost" onClick={() => setModal({ kind: 'nosale' })}>No sale</button>
        <button className="btn primary" onClick={() => setModal({ kind: 'functions' })}>Functions</button>
        <div className="who"><span className="avatar">{me.staff.name.slice(0, 1)}</span>{me.staff.name}<span className="role">{me.staff.role}</span></div>
        <button className="btn ghost" onClick={onSignOut}>Sign out</button>
      </header>

      <div className="banners">
        {offline && <div className="offline-banner" role="alert">
          Internet down{link?.downSince ? ` since ${new Date(link.downSince).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}. Keep trading: bills, kitchen, printing and cash work as normal.
          Cards: take them on the card machine by itself, then <b>Pay › Card taken on the machine</b> (manager). Loyalty, gift cards, card holds, charge to room and email receipts are off until it is back.
        </div>}
        {printProblem && <div className="print-warning" role="alert">{printProblem}</div>}
        {me.training && <div className="training-banner">Training mode: nothing on this till is a real sale. Cash only, no card machine.</div>}
      </div>

      <aside className="orders">
        <div className="side-head">Open bills</div>
        <button className="btn primary wide" onClick={() => setModal({ kind: hasPlan ? 'plan' : 'new' })}>{hasPlan ? 'Tables' : 'New table'}</button>
        <button className="btn wide" onClick={() => run(async () => { setOrder(await api.open('bar')); refreshOrders(); })}>Bar sale</button>
        <button className="btn wide" onClick={() => run(async () => { setOrder(await api.open('takeaway')); refreshOrders(); })}>Takeaway</button>
        <div className="order-list">
          {orders.map((o) => (
            <button key={o.id} className={`order-chip ${order?.id === o.id ? 'on' : ''}`} onClick={() => pick(o.id)}>
              <span>{tableName(o.table_label, o.order_type)}</span>
              <span className="muted">{money(o.due_pence - o.paid_pence)}</span>
            </button>
          ))}
          {orders.length === 0 && <div className="muted small">No open bills</div>}
        </div>
      </aside>

      <main className="products">
        {layout ? <LayoutGrid layout={layout} menu={menu} limits={limits} page={page} onPage={setPage} disabled={busy || order?.status === 'closed'}
          onAdd={add} onSizes={setSizes} /> : <>
        <nav className="tabs">
          {tabs.map((c) => (
            <button key={c} className={`tab ${tab === c ? 'on' : ''}`} onClick={() => { setTab(c); setCategory(null); }}>{c}</button>
          ))}
        </nav>
        {categories.length > 1 && (
          <nav className="cats">
            {categories.map((c) => (
              <button key={c} className={`cat ${activeCategory === c ? 'on' : ''}`} onClick={() => setCategory(c)}>{c}</button>
            ))}
          </nav>
        )}
        <div className="grid">
          {tiles(menu.filter((i) => topLevel(i) === tab && (categories.length <= 1 || i.category === activeCategory))).map((t) =>
            t.items.length === 1 ? (
              <button key={t.key} className={`product ${soldOut(limitOf(t.items[0]!.plu)) ? 'soldout' : ''}`} disabled={busy || order?.status === 'closed'} onClick={() => add(t.items[0]!)}>
                <span className="pname">{t.items[0]!.name}</span>
                <span className="pprice">{t.items[0]!.open_price ? "Type price" : money(t.items[0]!.price_pence)}<LimitTag limit={limitOf(t.items[0]!.plu)} /></span>
              </button>
            ) : (
              <button key={t.key} className="product sizes" disabled={busy || order?.status === 'closed'} onClick={() => setSizes(t)}>
                <span className="pname">{t.name}</span>
                <span className="pprice">{t.items.length} sizes · from {money(t.items[0]!.price_pence)}</span>
              </button>
            ))}
        </div>
        </>}
      </main>

      <section className="basket">
        {order ? <Basket order={order} onMove={hasPlan || order.order_type === 'table' ? () => setModal({ kind: 'move' }) : undefined}
          onCovers={(n) => run(async () => setOrder(await api.setCovers(order.id, n)))} onPark={() => setOrder(null)} onLine={(line) => setModal({ kind: 'line', line })}
          onPrintBill={() => run(async () => { await api.printReceipt(order.id); setToastOk('Bill sent to the printer'); })}
          onDiscount={() => setModal({ kind: 'discount' })} onAllergy={() => setModal({ kind: 'allergy' })} /> :
          <div className="empty">Pick a bill or tap a product to start a bar sale</div>}
        <div className="totals">
          {order && order.order_type === 'table' && (
            <>
              <div className="row muted"><span>Items</span><span>{money(order.items_pence)}</span></div>
              {order.service_charge_bp > 0 ? (
                <button className="row service" onClick={() => setModal({ kind: 'service' })}>
                  <span>Service {order.service_charge_bp / 100}% <span className="small muted">tap to remove</span></span><span>{money(order.service_pence)}</span>
                </button>
              ) : (
                <div className="row muted small"><span>Service removed: {order.service_removed_reason}</span><span>£0.00</span></div>
              )}
            </>
          )}
          {order && (order.discounts ?? []).map((d) => (
            <button key={d.id} className="row discount-row" onClick={() => setModal({ kind: 'undiscount', id: d.id })}>
              <span>{d.name}{d.line_id ? ` · ${order.lines.find((l) => l.id === d.line_id)?.name ?? ''}` : ''}</span>
              <span>{d.line_id && d.line_discount_pence != null ? `−${money(d.line_discount_pence)}` : ''}</span>
            </button>
          ))}
          {order && (order.discount_pence ?? 0) > 0 && <div className="row muted"><span>Discounts</span><span>−{money(order.discount_pence!)}</span></div>}
          <div className="row"><span>Total</span><span>{money(order?.due_pence ?? 0)}</span></div>
          {order && order.paid_pence > 0 && <div className="row muted"><span>Paid</span><span>{money(order.paid_pence)}</span></div>}
          <div className="row big"><span>To pay</span><span>{money(Math.max(0, remaining))}</span></div>
          {order && order.status === 'open' && remaining < 0 && (
            <button className="overpaid" onClick={() => setModal({ kind: 'giveback' })}>
              <b>Overpaid by {money(-remaining)}</b><span>Give it back to the customer before the bill can close · tap here</span>
            </button>
          )}
        </div>
        <div className="actions">
          {order && unsent > 0 ? (
            <button className="btn send wide" disabled={busy} onClick={() => run(async () => { setOrder(await api.send(order.id)); refreshOrders(); })}>
              <span>Send</span><span className="sub">{unsent} new {unsent === 1 ? 'item' : 'items'}</span>
            </button>
          ) : (
            <AwayButton next={order?.next_course ?? null} disabled={!order || busy}
              onAway={() => run(async () => { setOrder(await api.away(order!.id)); })}
              onPick={() => setModal({ kind: 'away' })} />
          )}
          <button className="btn primary wide" disabled={!order || busy}
            onClick={() => (remaining === 0 ? run(async () => { const o = await api.close(order!.id); setOrder(null); refreshOrders(); setModal({ kind: 'done', change: 0, total: o.due_pence, orderId: o.id }); }) : setModal({ kind: 'pay' }))}>
            {remaining === 0 && order ? (order.due_pence === 0 ? 'Close empty bill' : 'Close bill') : `Pay ${money(remaining)}`}
          </button>
        </div>
      </section>

      {sizes && (
        <div className="overlay" onClick={() => setSizes(null)}>
          <div className="dialog sizes-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="pin-title">{sizes.name}</div>
            <div className="size-grid">
              {sizes.items.map((i) => (
                <button key={i.plu} className={`size ${soldOut(limitOf(i.plu)) ? 'soldout' : ''}`} disabled={busy} onClick={() => { setSizes(null); add(i); }}>
                  <span className="size-name">{i.measure ?? i.name}</span>
                  <span className="pprice">{i.open_price ? "Type price" : money(i.price_pence)}{i.sold_by_weight ? '/kg' : ''}<LimitTag limit={limitOf(i.plu)} /></span>
                </button>
              ))}
            </div>
            <button className="btn wide" onClick={() => setSizes(null)}>Cancel</button>
          </div>
        </div>
      )}

      {toast && <div className="toast" role="alert" onClick={() => setToast(null)}>{toast}</div>}
      {toastOk && !toast && <div className="toast ok" role="status">{toastOk}</div>}
      {modal?.kind === 'reports' && <Reports me={me} onClose={() => { setModal(null); refreshOrders(); }} />}

      {modal?.kind === 'new' && <NewTable openTables={orders} onCancel={() => setModal(null)} onOpen={(label) => run(async () => {
        // A table that already has a bill opens that bill rather than starting a second one.
        const existing = orders.find((o) => o.order_type === 'table' && o.table_label?.toLowerCase() === label.toLowerCase());
        setOrder(existing ? await api.order(existing.id) : await api.open('table', label));
        setModal(null);
        refreshOrders();
      })} />}

      {modal?.kind === 'line' && order && <LineSheet line={modal.line} allergens={menu.find((i) => i.plu === modal.line.plu)?.allergens} error={modalError} onCancel={() => setModal(null)}
        quickNotes={notesFor(notes, modal.line.course, menu.find((i) => i.plu === modal.line.plu)?.category)} seats={order.order_type === 'table' ? Math.max(order.covers ?? 0, 6) : 0}
        onVoid={() => setModal({ kind: 'void', line: modal.line })}
        onChange={(change) => runInModal(async () => {
          const o = await api.editLine(order.id, modal.line.id, change);
          setOrder(o);
          const updated = o.lines.find((l) => l.id === modal.line.id);
          setModal(updated && change.note === undefined ? { kind: 'line', line: updated } : null);
        })} />}

      {modal?.kind === 'service' && order && <ReasonThenApproval me={me} error={modalError} title={`Remove ${order.service_charge_bp / 100}% service charge`}
        reasons={SERVICE_REASONS} onCancel={() => setModal(null)}
        onConfirm={(reason, pin) => runInModal(async () => { setOrder(await api.removeService(order.id, reason, pin)); setModal(null); refreshOrders(); })} />}

      {modal?.kind === 'away' && order && (
        <div className="overlay" onClick={() => setModal(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="pin-title">Call which course?</div>
            {modalError && <div className="pin-error" role="alert">{modalError}</div>}
            {(['small', 'large', 'dessert'] as FoodCourse[]).map((c) => {
              const held = order.lines.filter((l) => l.status === 'active' && l.course === c && l.sent_at && !l.away_at).length;
              return <button key={c} className="btn wide" disabled={held === 0}
                onClick={() => runInModal(async () => { setOrder(await api.away(order.id, c)); setModal(null); })}>
                {courseLabel(c)} {held > 0 ? `(${held} held)` : '(nothing held)'}</button>;
            })}
            <button className="btn wide" onClick={() => setModal(null)}>Cancel</button>
          </div>
        </div>
      )}

      {modal?.kind === 'void' && order && <VoidLine me={me} line={modal.line} order={order} error={modalError} onCancel={() => setModal(null)}
        onVoid={(reason, pin) => runInModal(async () => { setOrder(await api.voidLine(order.id, modal.line.id, reason, pin)); setModal(null); refreshOrders(); })}
        onVoidAndGiveBack={(p) => runInModal(async () => {
          const r = await api.voidAndGiveBack(order.id, modal.line.id, p);
          setOrder(r.order); setModal(null); refreshOrders(); afterGiveBack(r);
        })} />}
      {modal?.kind === 'giveback' && order && <GiveBackDialog me={me} order={order} error={modalError} onCancel={() => setModal(null)}
        onGive={(p) => runInModal(async () => { const r = await api.giveBack(order.id, p); setOrder(r.order); setModal(null); afterGiveBack(r); })} />}

      {modal?.kind === 'nosale' && <NoSale me={me} error={modalError} onCancel={() => setModal(null)}
        onConfirm={(reason, pin) => runInModal(async () => { await api.noSale(reason, pin); setModal(null); setToast('Drawer opened. Recorded in the journal.'); })} />}

      {modal?.kind === 'pay' && order && <Pay remaining={split ? Math.min(split.amount, remaining) : remaining} card={me.training ? undefined : me.card} error={modalError}
        onCancel={() => { setSplit(null); setModal(null); }} onSplit={order.status === 'open' && remaining > 0 && !split ? () => setModal({ kind: 'split' }) : undefined}
        onLeat={me.leat && !order.training ? () => setModal({ kind: 'leatpay' }) : undefined}
        onElsewhere={!order.training && (order.elsewhere_left_pence ?? 0) > 0 ? () => setModal({ kind: 'elsewhere' }) : undefined}
        hold={order.hold?.status === 'held' && !offline ? order.hold.held_pence : undefined}
        onRoom={order.order_type !== 'room' && !order.training && !offline ? () => setModal({ kind: 'chargeroom' }) : undefined}
        offline={offline}
        onManualCard={order.training ? undefined : () => setModal({ kind: 'manualcard', amount: split ? Math.min(split.amount, remaining) : remaining })}
        onHold={() => runInModal(async () => { const r = await api.holdTake(order.id); if (r.notice) setToast(r.notice); await afterPayment(r.order, 0); })}
        onCard={(amountPence) => runInModal(async () => {
          const r = await api.cardStart(order.id, amountPence);
          setModal({ kind: 'card', attempt: r.attempt });
        })}
        onPay={(p) => runInModal(async () => {
          const o = await api.pay(order.id, p);
          await afterPayment(o, (p.tenderedPence ?? p.amountPence) - p.amountPence);
        })} />}

      {modal?.kind === 'manualcard' && order && <ManualCard me={me} amount={modal.amount} error={modalError} onCancel={() => setModal({ kind: 'pay' })}
        onRecord={(p) => runInModal(async () => { const o = await api.payManualCard(order.id, p); await afterPayment(o, 0); })} />}

      {modal?.kind === 'discount' && order && <Discount me={me} order={order} onCancel={() => setModal(null)}
        onDone={(o) => { setOrder(o); setModal(null); refreshOrders(); setToastOk('Discount added. Recorded in the journal.'); }} />}
      {modal?.kind === 'undiscount' && order && (() => {
        const d = (order.discounts ?? []).find((x) => x.id === modal.id);
        return d ? <RemoveDiscount me={me} order={order} discount={d} onCancel={() => setModal(null)}
          onDone={(o) => { setOrder(o); setModal(null); refreshOrders(); }} /> : null;
      })()}

      {(modal?.kind === 'plan' || modal?.kind === 'move') && <TablePlan mode={modal.kind === 'plan' ? 'open' : 'move'} current={order?.table_label}
        onClose={() => setModal(null)}
        onOpenBill={(id) => run(async () => { setOrder(await api.order(id)); setModal(null); })}
        onNewBill={(label, covers) => run(async () => { setOrder(await api.open('table', label, covers)); setModal(null); refreshOrders(); })}
        onMove={(label) => run(async () => { if (order) { setOrder(await api.moveTable(order.id, label)); setToastOk(`Moved to table ${label}`); } setModal(null); refreshOrders(); })} />}
      {modal?.kind === 'weigh' && <WeighPad item={modal.item} onCancel={() => setModal(null)} onAdd={(g) => addWeighed(modal.item, g)} />}
      {modal?.kind === 'rescan' && (
        <div className="overlay"><div className="dialog centre-text">
          <div className="pin-title">Scanned twice?</div>
          <div className="pin-hint">{modal.name} with this label is already on the bill. Only add it again if it is a second piece with its own label.</div>
          <div className="row-btns">
            <button className="btn wide" onClick={() => setModal(null)}>Don't add</button>
            <button className="btn primary wide" onClick={() => scanCode(modal.code, true)}>Add again</button>
          </div>
        </div></div>
      )}
      {modal?.kind === 'allergens' && <AllergenFinder menu={onTill(menu, layout, limits)} onClose={() => setModal(null)} />}
      {modal?.kind === 'clock' && <Clock onClose={() => setModal(null)} />}
      {modal?.kind === 'cash' && <Cash me={me} onClose={() => setModal(null)} onToast={setToastOk} />}
      {modal?.kind === 'recent' && <RecentBills me={me} onClose={() => setModal(null)} onToast={setToast}
        onReopened={(o) => { setOrder(o); setModal(null); refreshOrders(); setToastOk(`${o.bill_ref ?? 'Bill'} reopened. Recorded in the journal.`); }} />}

      {modal?.kind === 'card' && order && <CardWait me={me} attempt={modal.attempt}
        onApproved={(o) => run(() => afterPayment(o, 0))}
        onBack={() => setModal({ kind: 'pay' })} />}

      {modal?.kind === 'chargeroom' && order && <ChargeToRoom me={me} order={order} amount={split ? Math.min(split.amount, remaining) : remaining} error={modalError}
        onCancel={() => setModal({ kind: 'pay' })}
        onCharge={(p) => runInModal(async () => { const o = await api.chargeToRoom(order.id, p); await afterPayment(o, 0); })} />}
      {modal?.kind === 'checkin' && <CheckIn onCancel={() => setModal(null)}
        onDone={(r) => { setOrder(r.order); refreshOrders(); setModal(r.hold ? { kind: 'holdwait', hold: r.hold } : null); if (!r.hold) setToastOk('Checked in'); }} />}
      {modal?.kind === 'holdwait' && <HoldWait hold={modal.hold} onClose={() => { setModal(null); if (order) run(async () => setOrder(await api.order(order.id))); }}
        onDone={(o) => { setOrder(o); setModal(null); setToastOk(`Card held ${money(o.hold?.held_pence ?? 0)}. Nothing taken yet.`); }} />}
      {modal?.kind === 'addhold' && order && <AddHold order={order} error={modalError} onCancel={() => setModal(null)}
        onStart={(pence, nights) => runInModal(async () => { const r = await api.startHold(order.id, pence, nights); setOrder(r.order); setModal(r.hold ? { kind: 'holdwait', hold: r.hold } : null); })} />}
      {modal?.kind === 'releasehold' && order && <ReleaseHold me={me} order={order} error={modalError} onCancel={() => setModal(null)}
        onRelease={(reason, pin) => runInModal(async () => { setOrder(await api.holdRelease(order.id, reason, pin)); setModal(null); setToastOk('Card hold let go. Recorded in the journal.'); })} />}
      {modal?.kind === 'openprice' && <OpenPrice item={modal.item} error={modalError} onCancel={() => setModal(null)}
        onAdd={(pricePence, note) => add(modal.item, { pricePence, note })} />}
      {modal?.kind === 'elsewhere' && order && <PaidElsewhere me={me} order={order} error={modalError} onCancel={() => setModal({ kind: 'pay' })}
        onPay={(p) => runInModal(async () => { const o = await api.payElsewhere(order.id, p); await afterPayment(o, 0); })} />}
      {modal?.kind === 'leat' && order && <LeatPanel order={order} onOrder={(o) => { setOrder(o); refreshOrders(); }} onClose={() => setModal(null)} />}
      {modal?.kind === 'leatpay' && order && <LeatPay order={order} amount={split ? Math.min(split.amount, remaining) : remaining}
        onBack={() => setModal({ kind: 'pay' })} onPaid={(o) => run(() => afterPayment(o, 0))} />}

      {modal?.kind === 'functions' && <FunctionsMenu me={me} order={order} onClose={() => setModal(null)} onPick={(f: FunctionId) => {
        if (f === 'tables') setModal({ kind: hasPlan ? 'plan' : 'new' });
        else if (f === 'takeaway') run(async () => { setOrder(await api.open('takeaway')); setModal(null); refreshOrders(); });
        else if (f === 'bills') setModal({ kind: 'recent' });
        else if (f === 'checkin' || f === 'addhold' || f === 'releasehold') setModal({ kind: f });
        else setModal({ kind: f } as Modal);
      }} />}
      {modal?.kind === 'options' && <OptionsPicker item={modal.item} groups={groups} onCancel={() => setModal(null)}
        onAdd={(mods) => add(modal.item, { mods })} />}
      {modal?.kind === 'allergy' && order && <AllergyTags order={order} menu={menu} error={modalError} onCancel={() => setModal(null)}
        onSave={(list) => runInModal(async () => { setOrder(await api.setAllergies(order.id, list)); setModal(null); })} />}
      {modal?.kind === 'allergywarn' && (
        <div className="overlay"><div className="dialog centre-text">
          <div className="pin-title">Allergy on this bill</div>
          <div className="pin-error">{modal.item.name} contains or may contain {modal.hit.join(', ')}.</div>
          <div className="pin-hint">Check with the guest and the kitchen before adding it.</div>
          <div className="row-btns">
            <button className="btn wide" onClick={() => setModal(null)}>Don't add</button>
            <button className="btn wide danger" onClick={() => add(modal.item, modal.extra, { allergy: true })}>Add anyway</button>
          </div>
        </div></div>
      )}
      {modal?.kind === 'c25' && <Challenge25 name={modal.item.name} onCancel={() => setModal(null)}
        onRefuse={() => setModal({ kind: 'refusal' })}
        onOk={() => run(async () => {
          const o = order ?? await api.open('bar');
          const checked = await api.ageChecked(o.id);
          await addTo(checked, modal.item, modal.extra);
        })} />}
      {modal?.kind === 'licence' && <LicenceBlock me={me} name={modal.item.name} error={modalError} onCancel={() => setModal(null)}
        onAllow={(reason, pin) => runInModal(async () => {
          const o = order ?? await api.open('bar');
          const allowed = await api.licenceOverride(o.id, reason, pin);
          setOrder(allowed);
          if (me.site.challenge25 !== false && !allowed.age_checked_by) setModal({ kind: 'c25', item: modal.item, extra: modal.extra });
          else await addTo(allowed, modal.item, modal.extra);
        })} />}
      {modal?.kind === 'refusal' && <Refusal error={modalError} onCancel={() => setModal(null)}
        onSave={(reason, note) => runInModal(async () => { await api.refusal(reason, note); setModal(null); setToastOk('Refusal recorded in the register.'); })} />}
      {modal?.kind === 'split' && order && <SplitBill order={order} onCancel={() => setModal(null)}
        onPay={(amount, lineIds) => { setSplit({ amount, lineIds }); setModal({ kind: 'pay' }); }} />}
      {modal?.kind === 'moveitems' && order && <MoveItems order={order} open={orders} error={modalError} onCancel={() => setModal(null)}
        onMove={(lineIds, to) => runInModal(async () => {
          const r = await api.moveLines(order.id, lineIds, to);
          setOrder(r.from); setModal(null); refreshOrders();
          setToastOk(`Moved to ${tableName(r.to.table_label, r.to.order_type)}. Recorded in the journal.`);
        })} />}
      {modal?.kind === 'join' && order && <JoinTables order={order} open={orders} error={modalError} onCancel={() => setModal(null)}
        onJoin={(fromId) => runInModal(async () => { setOrder(await api.merge(fromId, order.id)); setModal(null); refreshOrders(); setToastOk('Tables joined. Recorded in the journal.'); })} />}
      {modal?.kind === 'handover' && order && <HandOver order={order} error={modalError} onCancel={() => setModal(null)}
        onPick={(id) => runInModal(async () => { const o = await api.transfer(order.id, id); setOrder(o); setModal(null); setToastOk(`Handed to ${o.server_name}.`); })} />}
      {modal?.kind === 'soldout' && <SoldOut menu={menu} onClose={() => setModal(null)} onChanged={refreshLimits} />}
      {modal?.kind === 'email' && <EmailReceipt error={modalError} busy={busy} onCancel={() => setModal(null)}
        onSend={(email) => runInModal(async () => { await api.emailReceipt(modal.orderId, email); setModal(null); setToastOk('Receipt emailed.'); })} />}

      {modal?.kind === 'done' && (
        <div className="overlay" onClick={() => setModal(null)}>
          <div className="dialog centre-text">
            <div className="pin-title">Bill closed</div>
            <div className="muted">Total {money(modal.total)}</div>
            {modal.change > 0 && <div className="change">Change {money(modal.change)}</div>}
            <div className="row-btns" onClick={(e) => e.stopPropagation()}>
              <button className="btn wide" onClick={() => run(async () => { await api.printReceipt(modal.orderId); setToastOk('Receipt sent to the printer'); setModal(null); })}>Print receipt</button>
              {me.email && !me.training && <button className="btn wide" onClick={() => setModal({ kind: 'email', orderId: modal.orderId })}>Email receipt</button>}
              <button className="btn primary wide" onClick={() => setModal(null)}>Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Basket({ order, onLine, onPark, onPrintBill, onDiscount, onMove, onCovers, onAllergy }: {
  order: Order; onLine: (l: Line) => void; onPark: () => void; onPrintBill: () => void; onDiscount: () => void;
  onMove?: () => void; onCovers: (n: number) => void; onAllergy: () => void;
}) {
  const groups = useMemo(() => COURSES.map((c) => ({ ...c, lines: order.lines.filter((l) => l.course === c.id) }))
    .filter((g) => g.lines.length > 0), [order]);
  const state = (lines: Line[]) => {
    const live = lines.filter((l) => l.status === 'active');
    if (live.length === 0) return '';
    if (live.every((l) => l.away_at)) return 'away';
    if (live.some((l) => l.sent_at && !l.away_at)) return 'held';
    return '';
  };
  return (
    <div className="lines">
      <div className="basket-head">
        <span>{tableName(order.table_label, order.order_type)}{order.bill_no ? <span className="bill-no">#{order.bill_no}</span> : null}
          {order.order_type === 'table' && <span className="covers-pill">
            <button aria-label="Fewer guests" onClick={() => onCovers(Math.max(1, (order.covers ?? 1) - 1))}>−</button>
            {order.covers ?? '–'} guests
            <button aria-label="More guests" onClick={() => onCovers(Math.min(99, (order.covers ?? 0) + 1))}>+</button>
          </span>}
        </span>
        <span className="row-btns">
          {order.order_type === 'table' && onMove && <button className="btn ghost small-btn" onClick={onMove}>Move</button>}
          <button className="btn ghost small-btn" disabled={order.due_pence === 0} onClick={onPrintBill}>Print bill</button>
          <button className="btn ghost small-btn" disabled={order.lines.every((l) => l.status !== 'active')} onClick={onDiscount}>Discount</button>
          <button className="btn ghost small-btn" onClick={onPark}>Park</button>
        </span>
      </div>
      {order.training && <div className="allergy-banner training">TRAINING BILL</div>}
      {order.allergies?.length ? <button className="allergy-banner" onClick={onAllergy}>ALLERGY: {order.allergies.join(', ')}</button>
        : order.status === 'open' && <button className="allergy-add" onClick={onAllergy}>+ Guest allergy</button>}
      {order.leat_contact_label && <div className="leat-guest">Leat: {order.leat_contact_label}</div>}
      <HoldTag order={order} />
      {order.charged_to_room && <div className="muted small">Charged to Room {order.charged_to_room}, signed by the guest</div>}
      {order.server_name && order.server_name && order.server_id !== order.opened_by && <div className="muted small">Server: {order.server_name}</div>}
      {groups.map((g) => (
        <div key={g.id}>
          <div className="course"><span>{g.label}</span>{state(g.lines) && <span className={`course-state ${state(g.lines)}`}>{state(g.lines) === 'away' ? 'Away' : 'Held'}</span>}</div>
          {g.lines.map((l) => (
            <button key={l.id} className={`line ${l.status === 'voided' ? 'voided' : ''}`} disabled={l.status !== 'active' || order.status !== 'open'}
              onClick={() => onLine(l)}>
              <span className="qty">{l.qty}</span>
              <span className="lname">{l.name}
                {(l.modifiers ?? []).map((m) => <span key={m.id} className="note mod">+ {m.name}{m.price > 0 ? ` ${money(m.price)}` : ''}</span>)}
                {l.seat ? <span className="note">Seat {l.seat}</span> : null}
                {l.split_paid_at ? <span className="note paid-note">Paid separately</span> : null}
                {l.weight_g ? <span className="note">{(l.weight_g / 1000).toFixed(3)} kg @ {money(l.price_per_kg_pence ?? 0)}/kg{l.weight_source === 'typed' ? ' · typed' : ''}</span> : null}
                {l.note && <span className="note">{l.note}</span>}
                {l.status === 'voided' && <span className="note">Void: {l.void_reason}</span>}</span>
              <span className="lprice">{money(l.line_total_pence)}</span>
              <span className={`dotstate ${l.status !== 'active' ? '' : l.sent_at ? 'sent' : 'new'}`} title={l.sent_at ? 'Sent' : 'Not sent yet'} />
            </button>
          ))}
        </div>
      ))}
      <RoomCharges order={order} />
    </div>
  );
}

// Tap to call the next held course; press and hold to choose a different one.
function AwayButton({ next, disabled, onAway, onPick }: { next: FoodCourse | null; disabled: boolean; onAway: () => void; onPick: () => void }) {
  const timer = useRef<number | undefined>(undefined);
  const held = useRef(false);
  const start = () => { held.current = false; timer.current = window.setTimeout(() => { held.current = true; onPick(); }, 550); };
  const end = () => window.clearTimeout(timer.current);
  return (
    <button className="btn send wide" disabled={disabled || !next}
      onPointerDown={start} onPointerUp={end} onPointerLeave={end}
      onClick={() => { if (!held.current) onAway(); }}
      onContextMenu={(e) => { e.preventDefault(); }}>
      <span>{next ? `Away: ${courseLabel(next)}` : 'Nothing held'}</span>
      <span className="sub">{next ? 'Next held course · hold for others' : 'All courses called'}</span>
    </button>
  );
}

function LineSheet({ line, allergens, error, onChange, onVoid, onCancel, quickNotes, seats }: {
  allergens?: import('./api').Allergens | null; quickNotes: string[]; seats: number;
  line: Line; error: string | null; onChange: (c: { course?: Course; note?: string; seat?: number | null }) => void; onVoid: () => void; onCancel: () => void;
}) {
  const [note, setNote] = useState(line.note ?? '');
  const kind = line.course === 'drinks' ? 'drink' : 'food';
  const toggle = (n: string) => setNote((cur) => {
    const parts = cur ? cur.split(', ') : [];
    const next = parts.includes(n) ? parts.filter((p) => p !== n) : [...parts, n];
    return next.join(', ').slice(0, 140);
  });
  return (
    <div className="overlay" onClick={onCancel}>
      <div className="dialog line-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="pin-title">{line.qty} × {line.name}</div>
        <AllergenInfo allergens={allergens} compact />
        <div className="muted small">{money(line.line_total_pence)} · {line.away_at ? 'Course called' : line.sent_at ? 'Sent, course held' : 'Not sent yet'}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}

        <div className="side-head">Note for the {kind === 'drink' ? 'bar' : 'kitchen'}</div>
        {line.sent_at ? <div className="muted small">{line.note ? `“${line.note}”. ` : ''}Notes are locked once the item has been sent.</div> : (
          <>
            <div className="chips">
              {quickNotes.map((n) => (
                <button key={n} className={`chip ${note.split(', ').includes(n) ? 'on' : ''}`} onClick={() => toggle(n)}>{n}</button>
              ))}
            </div>
            <input className="code small-input" value={note} maxLength={140} placeholder="Or type a note"
              onChange={(e) => setNote(e.target.value)} />
            <button className="btn primary wide" disabled={note === (line.note ?? '')} onClick={() => onChange({ note })}>Save note</button>
          </>
        )}

        {(line.modifiers ?? []).length > 0 && <div className="muted small">Options: {line.modifiers!.map((m) => m.name).join(', ')}</div>}
        {seats > 0 && <>
          <div className="side-head">Seat</div>
          <div className="chips">
            {Array.from({ length: seats }, (_, i) => i + 1).map((n) => (
              <button key={n} className={`chip ${line.seat === n ? 'on' : ''}`} onClick={() => onChange({ seat: line.seat === n ? null : n })}>{n}</button>
            ))}
          </div>
        </>}

        <div className="side-head">Course</div>
        {line.away_at ? <div className="muted small">This course has been called, so it can't move.</div> : (
          <div className="chips">
            {COURSES.map((c) => (
              <button key={c.id} className={`chip ${line.course === c.id ? 'on' : ''}`} disabled={line.course === c.id}
                onClick={() => onChange({ course: c.id })}>{c.label}</button>
            ))}
          </div>
        )}

        <div className="row-btns">
          <button className="btn wide danger" onClick={onVoid}>Void item</button>
          <button className="btn wide" onClick={onCancel}>Done</button>
        </div>
      </div>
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

function VoidLine({ me, line, order, error, onVoid, onVoidAndGiveBack, onCancel }: {
  me: Me; line: Line; order: Order; error: string | null; onVoid: (reason: string, pin?: string) => void;
  onVoidAndGiveBack: (p: { idempotencyKey: string; reason: string; paymentId?: string; approverPin?: string }) => void; onCancel: () => void;
}) {
  // Money already taken covers this item: a manager voids it and the difference goes back to the customer.
  const left = order.due_pence - order.paid_pence;
  const lineDue = Math.round(line.line_total_pence * (1 + (order.service_charge_bp ?? 0) / 10000));
  if ((order.paid_pence > 0 && lineDue > left) || (error ?? '').includes('more paid than the bill')) {
    return <GiveBackFlow me={me} order={order} over={Math.min(order.paid_pence, lineDue - Math.max(0, left))}
      title={`Void ${line.qty} × ${line.name}`} reasons={VOID_REASONS} error={error && !error.includes('more paid than the bill') ? error : null}
      intro={`${money(order.paid_pence)} has been paid on this bill and only ${money(Math.max(0, left))} is left to pay, so voiding this gives the customer money back.`}
      onGive={(p) => onVoidAndGiveBack({ ...p, reason: p.reason! })} onCancel={onCancel} />;
  }
  return <ReasonThenApproval me={me} error={error} title={`Void ${line.qty} × ${line.name}`} reasons={VOID_REASONS} onConfirm={onVoid} onCancel={onCancel} />;
}

const GIVE_TO: Record<string, string> = { cash: 'Cash from the drawer', card: 'Back to the card', card_manual: 'On the card machine by hand (card offline)', giftcard: 'Back to the gift card', prepaid: 'Back to the prepaid balance' };

/** The bill is overpaid (a card give-back failed): give the rest back. */
function GiveBackDialog({ me, order, error, onGive, onCancel }: { me: Me; order: Order; error: string | null; onGive: (p: { idempotencyKey: string; paymentId?: string; approverPin?: string }) => void; onCancel: () => void }) {
  const over = order.paid_pence - order.due_pence;
  return <GiveBackFlow me={me} order={order} over={over} title={`Give back ${money(over)}`} error={error}
    intro="The customer has paid more than the bill. Give the difference back before the bill can close." onGive={onGive} onCancel={onCancel} />;
}

/** Reason (for a void), then where the money goes, then a manager's PIN unless a manager is signed in. */
function GiveBackFlow({ me, order, over, title, reasons, intro, error, onGive, onCancel }: {
  me: Me; order: Order; over: number; title: string; reasons?: string[]; intro: string; error: string | null;
  onGive: (p: { idempotencyKey: string; reason?: string; paymentId?: string; approverPin?: string }) => void; onCancel: () => void;
}) {
  const [key] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState<string | null>(reasons ? null : 'Overpaid');
  const [to, setTo] = useState<string | null | undefined>(undefined);   // undefined: not chosen yet; null: cash first, then cards
  const ways = order.payments.filter((p) => ['cash', 'card', 'card_manual', 'giftcard', 'prepaid'].includes(p.tender) && p.amount_pence - (p.refunded_pence ?? 0) >= over);
  const send = (pin?: string) => onGive({ idempotencyKey: key, ...(reasons ? { reason: reason! } : {}), ...(to ? { paymentId: to } : {}), ...(pin ? { approverPin: pin } : {}) });
  const isManager = me.staff.role === 'manager' || me.staff.role === 'admin';
  if (reason && to !== undefined && !isManager) {
    return (
      <div className="overlay"><div className="dialog">
        <PinPad title="Manager PIN" hint={`${title}: give back ${money(over)}`} error={error} onSubmit={send} onCancel={onCancel} />
      </div></div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">{title}</div>
        <div className="pin-hint">{intro}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        {!reason ? (
          <>
            <div className="pin-hint"><b>Why is it being voided?</b></div>
            <div className="reasons">{reasons!.map((r) => <button key={r} className="btn wide" onClick={() => setReason(r)}>{r}</button>)}</div>
          </>
        ) : (
          <>
            <div className="pin-hint"><b>Give {money(over)} back how?</b>{isManager ? '' : ' A manager approves next.'}</div>
            <div className="reasons">
              {ways.map((p) => (
                <button key={p.id} className="btn wide" onClick={() => { setTo(p.id); if (isManager) onGive({ idempotencyKey: key, ...(reasons ? { reason } : {}), paymentId: p.id }); }}>
                  {GIVE_TO[p.tender]} <span className="small muted">· paid {money(p.amount_pence)}</span>
                </button>
              ))}
              {ways.length !== 1 && (
                <button className="btn wide" onClick={() => { setTo(null); if (isManager) onGive({ idempotencyKey: key, ...(reasons ? { reason } : {}) }); }}>
                  Cash first, then cards
                </button>
              )}
            </div>
          </>
        )}
        <button className="btn wide" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function NoSale({ me, error, onConfirm, onCancel }: { me: Me; error: string | null; onConfirm: (reason: string, pin?: string) => void; onCancel: () => void }) {
  return <ReasonThenApproval me={me} error={error} title="Open drawer, no sale" reasons={['Change for float', 'Cash lift', 'Petty cash', 'Till check']} onConfirm={onConfirm} onCancel={onCancel} />;
}

function Pay({ remaining, card, error, onPay, onCard, onCancel, onSplit, onLeat, onElsewhere, hold, onHold, onRoom, offline, onManualCard }: {
  remaining: number; card?: Me['card']; error: string | null; onCancel: () => void; onSplit?: () => void; onLeat?: () => void; onElsewhere?: () => void;
  hold?: number; onHold?: () => void; onRoom?: () => void; offline?: boolean; onManualCard?: () => void;
  onPay: (p: { tender: 'cash'; amountPence: number; tenderedPence?: number }) => void;
  onCard: (amountPence: number) => void;
}) {
  const [entry, setEntry] = useState('');
  const tendered = entry ? Number(entry) : 0;
  const notes = [500, 1000, 2000, 5000].filter((n) => n >= remaining).slice(0, 3);
  const cash = (t: number) => onPay({ tender: 'cash', amountPence: Math.min(t, remaining), tenderedPence: t });
  const cardPart = tendered > 0 && tendered < remaining;
  return (
    <div className="overlay">
      <div className="dialog pay">
        <div className="pin-title">To pay {money(remaining)}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="pay-cols">
          <div>
            <div className="side-head">Card {card?.testMode && <span className="test-badge">TEST MODE</span>}</div>
            {hold !== undefined && onHold && <>
              <button className="btn primary wide big-btn" onClick={onHold}>Take {money(remaining)} from card hold</button>
              <div className="muted small">{money(hold)} is held on the guest's card.{remaining > hold ? ' The hold is raised to the bill first; if the card says no, the hold is taken and the rest paid the usual way.' : ' The rest of the hold goes back to the guest.'}</div>
            </>}
            {card?.available ? (
              <>
                <button className="btn primary wide big-btn" onClick={() => onCard(remaining)}>Card machine {money(remaining)}</button>
                <button className="btn wide" disabled={!cardPart} onClick={() => onCard(tendered)}>
                  {cardPart ? `Card machine ${money(tendered)} (split)` : 'Split: type an amount, then tap here'}
                </button>
                <div className="muted small">The bill is only paid once Dojo confirms the card.</div>
              </>
            ) : offline ? (
              <div className="muted small">The internet is down, so the till cannot reach the card machine. Switch the card machine to work on its own, take the card on it, then record it here.</div>
            ) : (
              <div className="muted small">No card machine is linked to this till. A manager can link one in the back office under Devices.</div>
            )}
            {onManualCard && (offline
              ? <button className="btn primary wide big-btn" onClick={onManualCard}>Card taken on the machine {money(remaining)}</button>
              : <button className="btn ghost wide small" onClick={onManualCard}>Card machine not linking? Record a card taken on the machine by itself</button>)}
          </div>
          <div>
            <div className="side-head">Cash</div>
            <button className="btn primary wide" onClick={() => cash(remaining)}>Exact {money(remaining)}</button>
            <div className="row-btns">{notes.map((n) => <button key={n} className="btn wide" onClick={() => cash(n)}>{money(n)}</button>)}</div>
            <div className="tendered">Amount {money(tendered)}</div>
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
        <div className="row-btns">
          {onSplit && <button className="btn wide" onClick={onSplit}>Split the bill</button>}
          {onLeat && <button className="btn wide" onClick={onLeat}>Gift card / prepaid</button>}
          {onElsewhere && <button className="btn wide" onClick={onElsewhere}>Room paid elsewhere</button>}
          {onRoom && <button className="btn wide" onClick={onRoom}>Charge to room</button>}
          <button className="btn wide" onClick={onCancel}>Back</button>
        </div>
      </div>
    </div>
  );
}

/**
 * What staff can sell on this till right now, for the allergen list: the buttons on the
 * site's layout (every size of a drink on a button), or the whole menu if the site has no
 * layout, less anything sold out. Sizes of one drink are listed once, by the drink's name.
 */
function onTill(menu: MenuItem[], layout: MenuLayout | null, limits: ItemLimit[]): MenuItem[] {
  let items = menu;
  if (layout) {
    const plus = new Set(layout.pages.flatMap((pg) => pg.buttons.map((b) => b.plu)));
    const keys = new Set(menu.filter((i) => plus.has(i.plu) && i.measure).map((i) => i.group_key));
    items = menu.filter((i) => plus.has(i.plu) || (i.measure && keys.has(i.group_key)));
  }
  items = items.filter((i) => !soldOut(limits.find((l) => l.plu === i.plu)));
  const same = new Map<string, string | false>();
  for (const i of items) if (i.measure) {
    const a = JSON.stringify(i.allergens ?? null), had = same.get(i.group_key);
    same.set(i.group_key, had === undefined ? a : had === a ? a : false);
  }
  const seen = new Set<string>();
  const out: MenuItem[] = [];
  for (const i of items) {
    // Sizes are merged only when IndiCater records the same allergens for each.
    const merge = !!i.measure && same.get(i.group_key) !== false;
    const key = merge ? i.group_key : `p${i.plu}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(merge ? { ...i, name: i.base_name } : i);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const soldOut = (l: ItemLimit | undefined) => !!l && (l.remaining === null || l.remaining === 0);
function LimitTag({ limit }: { limit: ItemLimit | undefined }) {
  if (!limit) return null;
  return <span className="limit-tag">{soldOut(limit) ? ' · SOLD OUT' : ` · ${limit.remaining} left`}</span>;
}

const TOP_LEVELS = ['Food', 'Drink', 'Accommodation'];
const topLevel = (i: MenuItem) => (i.accommodation ? 'Accommodation' : i.course === 'drinks' ? 'Drink' : 'Food');

/** The site's till layout: pages of buttons in the places a manager set in the back office. */
function LayoutGrid({ layout, menu, limits, page, onPage, disabled, onAdd, onSizes }: {
  layout: MenuLayout; menu: MenuItem[]; limits: ItemLimit[]; page: number; onPage: (n: number) => void; disabled: boolean;
  onAdd: (i: MenuItem) => void; onSizes: (t: Tile) => void;
}) {
  const p = layout.pages[Math.min(page, layout.pages.length - 1)];
  const byPlu = useMemo(() => new Map(menu.map((i) => [i.plu, i])), [menu]);
  // A button for one size of a drink offers all its sizes, as on the standard screen.
  const groups = useMemo(() => {
    const g = new Map<string, MenuItem[]>();
    for (const i of menu) if (i.measure) g.set(i.group_key, [...(g.get(i.group_key) ?? []), i]);
    for (const v of g.values()) v.sort((a, b) => a.price_pence - b.price_pence);
    return g;
  }, [menu]);
  const sections = layout.pages.some((pg) => pg.section) ? [...new Set(layout.pages.map((pg) => pg.section ?? 'Other'))] : [];
  const cells = Array.from({ length: layout.cols * layout.rows }, (_, pos) => p?.buttons.find((b) => b.pos === pos) ?? null);
  return (
    <>
      {sections.length ? (
        <>
          {/* Top level (Food, Drink, Accommodation, Retail), then that section's pages. */}
          <nav className="tabs">
            {sections.map((s) => (
              <button key={s} className={`tab ${s === (p?.section ?? 'Other') ? 'on' : ''}`}
                onClick={() => onPage(layout.pages.findIndex((pg) => (pg.section ?? 'Other') === s))}>{s}</button>
            ))}
          </nav>
          <nav className="cats">
            {layout.pages.map((pg, i) => (pg.section ?? 'Other') !== (p?.section ?? 'Other') ? null : (
              <button key={pg.id} className={`cat ${pg === p ? 'on' : ''}`} style={pg.colour && pg === p ? { background: pg.colour, borderColor: pg.colour, color: '#111' } : undefined}
                onClick={() => onPage(i)}>{pg.name}</button>
            ))}
          </nav>
        </>
      ) : (
        <nav className="tabs">
          {layout.pages.map((pg, i) => (
            <button key={pg.id} className={`tab ${pg === p ? 'on' : ''}`} style={pg.colour && pg === p ? { background: pg.colour, borderColor: pg.colour, color: '#111' } : undefined}
              onClick={() => onPage(i)}>{pg.name}</button>
          ))}
        </nav>
      )}
      <div className="grid layout-grid" style={{ gridTemplateColumns: `repeat(${layout.cols}, 1fr)`, gridTemplateRows: `repeat(${layout.rows}, 1fr)` }}>
        {cells.map((b, pos) => {
          const item = b ? byPlu.get(b.plu) : undefined;
          if (!b || !item) return <div key={pos} className="cell-empty" />;
          const sizes = item.measure ? groups.get(item.group_key) ?? [item] : [item];
          const style = b.colour ? { borderLeft: `6px solid ${b.colour}` } : undefined;
          return sizes.length > 1 ? (
            <button key={pos} className="product sizes" style={style} disabled={disabled}
              onClick={() => onSizes({ key: item.group_key, name: b.label ?? item.base_name, items: sizes })}>
              <span className="pname">{b.label ?? item.base_name}</span>
              <span className="pprice">{sizes.length} sizes · from {money(sizes[0]!.price_pence)}</span>
            </button>
          ) : (
            <button key={pos} className={`product ${soldOut(limits.find((l) => l.plu === item.plu)) ? 'soldout' : ''}`} style={style} disabled={disabled} onClick={() => onAdd(item)}>
              <span className="pname">{b.label ?? item.name}</span>
              <span className="pprice">{item.open_price ? "Type price" : money(item.price_pence)}{item.sold_by_weight ? '/kg' : ''}<LimitTag limit={limits.find((l) => l.plu === item.plu)} /></span>
            </button>
          );
        })}
      </div>
    </>
  );
}

/** Typing a weight for an item sold by weight, when there is no scale label to scan. */
function WeighPad({ item, onAdd, onCancel }: { item: MenuItem; onAdd: (grams: number) => void; onCancel: () => void }) {
  const [entry, setEntry] = useState('');
  const grams = entry ? Number(entry) : 0;
  const price = Math.round((item.price_pence * grams) / 1000);
  return (
    <div className="overlay">
      <div className="dialog centre-text weigh">
        <div className="pin-title">{item.name}</div>
        <div className="pin-hint">{money(item.price_pence)} per kg ({money(Math.round(item.price_pence / 10))} per 100 g). Scan the scale label, or type the weight in grams.</div>
        <div className="tendered">{grams ? `${(grams / 1000).toFixed(3)} kg · ${money(price)}` : 'Weight in grams'}</div>
        <div className="keys small-keys">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
            <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 5)))}>{k}</button>
          ))}
        </div>
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Cancel</button>
          <button className="btn primary wide" disabled={grams < 1 || grams > 50000} onClick={() => onAdd(grams)}>Add {grams ? money(price) : ''}</button>
        </div>
      </div>
    </div>
  );
}

/** An item whose price is typed in, e.g. a room from eviivo: the amount and a booking reference. */
function OpenPrice({ item, error, onAdd, onCancel }: { item: MenuItem; error: string | null; onAdd: (pence: number, note: string) => void; onCancel: () => void }) {
  const [entry, setEntry] = useState('');
  const [ref, setRef] = useState('');
  const pence = entry ? Number(entry) : 0;
  const max = item.open_price_max_pence ?? 0;
  const ok = pence > 0 && pence <= max && ref.trim().length >= 3;
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">{item.name}</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="pin-hint">{item.accommodation ? "Type the amount from the guest's eviivo bill." : 'Type the price.'} Up to {money(max)}.</div>
      <div className="tendered">{money(pence)}</div>
      <div className="keys small-keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
          <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7)))}>{k}</button>
        ))}
      </div>
      <input className="text-input" value={ref} maxLength={60} placeholder={item.accommodation ? 'Booking reference or room' : 'Reference'}
        onChange={(e) => setRef(e.target.value)} />
      {pence > max && <div className="pin-error">That is more than {money(max)}. A manager can change the limit in the back office.</div>}
      <div className="row-btns">
        <button className="btn wide" onClick={onCancel}>Cancel</button>
        <button className="btn primary wide" disabled={!ok} onClick={() => onAdd(pence, ref.trim())}>Add {money(pence)}</button>
      </div>
    </div></div>
  );
}

/** A stay already paid to Booking.com, Expedia, eviivo online or by bank transfer. */
function PaidElsewhere({ me, order, error, onPay, onCancel }: {
  me: Me; order: Order; error: string | null; onCancel: () => void;
  onPay: (p: { amountPence: number; via: string; reference: string; approverPin?: string }) => void;
}) {
  const most = Math.min(order.elsewhere_left_pence ?? 0, order.due_pence - order.paid_pence);
  const [via, setVia] = useState('booking_com');
  const [ref, setRef] = useState('');
  const [pin, setPin] = useState<boolean>(false);
  const body = { amountPence: most, via, reference: ref.trim() };
  if (pin) return <PinPad title="Supervisor PIN" hint={`Paid elsewhere ${money(most)}: ${ref}`} error={error} onCancel={() => setPin(false)}
    onSubmit={(p) => onPay({ ...body, approverPin: p })} />;
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">Room paid elsewhere · {money(most)}</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="pin-hint">For a stay the guest has already paid. No money goes in the till; the sale is still recorded. Covers the accommodation on this bill only. Refunds happen where it was paid.</div>
      <div className="chips">{PAID_VIA.map((v) => <button key={v.id} className={`chip ${via === v.id ? 'on' : ''}`} onClick={() => setVia(v.id)}>{v.label}</button>)}</div>
      <input className="text-input" value={ref} maxLength={60} placeholder="Booking reference" onChange={(e) => setRef(e.target.value)} />
      <div className="row-btns">
        <button className="btn wide" onClick={onCancel}>Back</button>
        <button className="btn primary wide" disabled={ref.trim().length < 3 || most <= 0}
          onClick={() => (canApprove(me.staff.role) ? onPay(body) : setPin(true))}>Record {money(most)}</button>
      </div>
    </div></div>
  );
}

/**
 * A card taken on the card machine by itself, recorded by a manager with the machine receipt's
 * reference and the card's last 4 digits. Home Office matches these against Dojo every day.
 */
function ManualCard({ me, amount, error, onCancel, onRecord }: {
  me: Me; amount: number; error: string | null; onCancel: () => void;
  onRecord: (p: { amountPence: number; reference: string; last4: string; managerPin?: string }) => void;
}) {
  const [reference, setReference] = useState('');
  const [last4, setLast4] = useState('');
  const [pin, setPin] = useState(false);
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  const ok = /^[A-Za-z0-9/-]{4,30}$/.test(reference.trim()) && /^\d{4}$/.test(last4);
  const send = (managerPin?: string) => onRecord({ amountPence: amount, reference: reference.trim().toUpperCase(), last4, ...(managerPin ? { managerPin } : {}) });
  if (pin) return <PinPad title="Manager PIN" hint={`Card on the machine ${money(amount)} · ref ${reference.trim().toUpperCase()} · card ending ${last4}`} error={error}
    onCancel={() => setPin(false)} onSubmit={(p) => send(p)} />;
  return (
    <div className="overlay">
      <div className="dialog">
        <div className="pin-title">Card taken on the machine · {money(amount)}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <ol className="small manual-steps">
          <li>On the card machine, take <b>{money(amount)}</b> by itself (standalone).</li>
          <li>Only record it once the machine says <b>approved</b>, and keep the receipt.</li>
          <li>Type the reference from the receipt and the last 4 digits of the card.</li>
        </ol>
        <label className="field">Receipt reference<input className="text-input" value={reference} maxLength={30} autoFocus
          placeholder="e.g. auth code or transaction number" onChange={(e) => setReference(e.target.value.replace(/[^A-Za-z0-9/-]/g, ''))} /></label>
        <label className="field">Last 4 digits of the card<input className="text-input" value={last4} maxLength={4} inputMode="numeric"
          onChange={(e) => setLast4(e.target.value.replace(/\D/g, '').slice(0, 4))} /></label>
        <div className="muted small">A manager records this. Home Office checks every one against Dojo; one Dojo has no record of is flagged.</div>
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Back</button>
          <button className="btn primary wide" disabled={!ok} onClick={() => (manager ? send() : setPin(true))}>{manager ? 'Record card payment' : 'Manager PIN'}</button>
        </div>
      </div>
    </div>
  );
}
