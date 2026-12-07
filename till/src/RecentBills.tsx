import { useEffect, useState } from 'react';
import { api, money, tenderName, type ClosedSummary, type FoundBill, type Me, type Order, type Payment } from './api';
import { PinPad } from './PinPad';
import { ReopenBill } from './Functions';

const REFUND_REASONS = ['Complaint', 'Wrong item', 'Overcharged', 'Item not available', 'Guest changed mind'];
const TYPE: Record<string, string> = { table: 'Table', bar: 'Bar sale', takeaway: 'Takeaway' };

function when(iso: string) {
  return new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/**
 * Closed bills from the last 30 days: reprint a receipt, or refund part or all of a payment.
 * Refunds always need a manager; card refunds go back to the same card through Dojo.
 */
export function RecentBills({ me, onClose, onToast, onReopened }: { me: Me; onClose: () => void; onToast: (t: string) => void; onReopened?: (o: Order) => void }) {
  const [reopening, setReopening] = useState(false);
  const [list, setList] = useState<ClosedSummary[] | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [refunding, setRefunding] = useState<Payment | null>(null);
  // Recent: last 30 days, refunds allowed (manager). Find: any bill, any time, reprint only.
  const [tab, setTab] = useState<'recent' | 'find'>('recent');
  const [canRefund, setCanRefund] = useState(true);
  const [ref, setRef] = useState('');
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [found, setFound] = useState<{ bills: FoundBill[]; more: boolean } | null>(null);
  // One key per refund, kept through retries and PIN attempts, so it can only happen once.
  const [refundKey, setRefundKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { api.closedOrders().then((r) => setList(r.orders), (e: Error) => setError(e.message)); }, []);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };

  if (order && refunding) {
    return <RefundPayment me={me} order={order} payment={refunding} busy={busy} error={error}
      onCancel={() => { setRefunding(null); setError(null); }}
      onRefund={(amountPence, reason, approverPin) => run(async () => {
        const r = await api.refund(order.id, { idempotencyKey: refundKey, paymentId: refunding.id, amountPence, reason, approverPin });
        setRefundKey(crypto.randomUUID());
        setOrder(r.order); setRefunding(null);
        if (r.notice) setError(r.notice);
        else onToast(`Refunded ${money(amountPence)}${refunding.tender === 'cash' ? ' in cash. Open the drawer with No sale if needed' : refunding.tender === 'card_manual' ? '. Now give it back on the card machine (Refund) with the guest\'s card' : ' to the card'}. Recorded in the journal.`);
        api.closedOrders().then((x) => setList(x.orders), () => {});
      })} />;
  }

  if (order && reopening) {
    return <ReopenBill me={me} error={error} onCancel={() => { setReopening(false); setError(null); }}
      onReopen={(reason, pin) => run(async () => { const o = await api.reopen(order.id, reason, pin); setReopening(false); onReopened?.(o); })} />;
  }

  return (
    <div className="overlay">
      <div className="dialog recent">
        <div className="pin-title">{order ? `${order.bill_ref ? `${order.bill_ref} · ` : ''}${order.table_label ? `Table ${order.table_label}` : TYPE[order.order_type] ?? 'Bill'} · ${money(order.due_pence)}` : 'Bills'}</div>
        {!order && <div className="seg">
          <button className={`seg-btn ${tab === 'recent' ? 'on' : ''}`} onClick={() => { setTab('recent'); setError(null); }}>Last 30 days (refunds)</button>
          <button className={`seg-btn ${tab === 'find' ? 'on' : ''}`} onClick={() => { setTab('find'); setError(null); }}>Find a bill</button>
        </div>}
        {error && <div className="pin-error" role="alert">{error}</div>}

        {!order && tab === 'find' && (
          <div className="find-bill">
            <form className="find-row" onSubmit={(e) => { e.preventDefault(); run(async () => setFound(await api.findBills(ref.trim() ? { ref: ref.trim() } : { from, to }))); }}>
              <label>Bill number<input className="text-input" value={ref} placeholder="e.g. 1042" onChange={(e) => setRef(e.target.value)} /></label>
              <span className="muted small">or dates</span>
              <label>From<input className="text-input" type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
              <label>To<input className="text-input" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
              <button className="btn primary" disabled={busy}>Search</button>
            </form>
            <div className="recent-list">
              {found?.bills.length === 0 && <div className="muted">No bills found.</div>}
              {found?.bills.map((b) => (
                <button key={b.id} className="recent-row" disabled={busy} onClick={() => run(async () => { setCanRefund(false); setOrder(await api.order(b.id)); })}>
                  <span><b>{b.bill_ref}</b> · {b.table_label ? `Table ${b.table_label}` : TYPE[b.order_type] ?? b.order_type}</span>
                  <span className="muted small">{when(b.closed_at ?? b.opened_at)}{b.status === 'open' ? ' · open' : ''}</span>
                  <b>{money(b.due_pence)}</b>
                  <span className="muted small">{b.tenders ?? ''}</span>
                </button>
              ))}
              {found?.more && <div className="muted small">Showing the latest 200. Narrow the dates to see others.</div>}
            </div>
          </div>
        )}

        {!order && tab === 'recent' && (
          <div className="recent-list">
            {list === null && !error && <div className="muted">Loading…</div>}
            {list?.length === 0 && <div className="muted">No closed bills in the last 30 days.</div>}
            {list?.map((b) => (
              <button key={b.id} className="recent-row" disabled={busy} onClick={() => run(async () => { setCanRefund(true); setOrder(await api.order(b.id)); })}>
                <span>{b.bill_ref ? <b>{b.bill_ref} · </b> : null}{b.table_label ? `Table ${b.table_label}` : TYPE[b.order_type] ?? b.order_type}</span>
                <span className="muted small">{when(b.closed_at)}</span>
                <b>{money(b.due_pence)}</b>
                {b.refunded_pence > 0 ? <span className="refunded">−{money(b.refunded_pence)}</span> : <span />}
              </button>
            ))}
          </div>
        )}

        {order && (
          <div className="recent-bill">
            <div className="recent-lines">
              {order.lines.filter((l) => l.status === 'active').map((l) => (
                <div key={l.id} className="row"><span>{l.qty} × {l.name}</span><span>{money(l.line_total_pence)}</span></div>
              ))}
              {order.service_pence > 0 && <div className="row muted"><span>Service charge</span><span>{money(order.service_pence)}</span></div>}
            </div>
            <div className="side-head">Payments</div>
            {order.payments.map((p) => {
              const left = p.amount_pence - (p.refunded_pence ?? 0);
              return (
                <div key={p.id} className="row pay-row">
                  <span>{tenderName(p.tender)} {money(p.amount_pence)}
                    {p.gratuity_pence ? <span className="muted small"> + tip {money(p.gratuity_pence)}</span> : null}
                    {p.refunded_pence ? <span className="refunded"> refunded {money(p.refunded_pence)}</span> : null}</span>
                  {canRefund && <button className="btn" disabled={busy || left <= 0} onClick={() => { setError(null); setRefundKey(crypto.randomUUID()); setRefunding(p); }}>
                    {left > 0 ? 'Refund' : 'Refunded'}
                  </button>}
                </div>
              );
            })}
            {(order.refunds ?? []).filter((r) => r.status === 'failed').map((r) => (
              <div key={r.id} className="pin-error small">Card refund of {money(r.amount_pence)} failed: {r.detail}</div>
            ))}
            <div className="row-btns">
              <button className="btn wide" disabled={busy} onClick={() => run(async () => { await api.printReceipt(order.id); onToast('Receipt sent to the printer.'); })}>{order.status === 'closed' ? 'Reprint receipt' : 'Print bill'}</button>
              {canRefund && order.status === 'closed' && onReopened && <button className="btn wide" disabled={busy} onClick={() => { setError(null); setReopening(true); }}>Reopen bill</button>}
              <button className="btn wide" onClick={() => { setOrder(null); setError(null); }}>Back to the list</button>
            </div>
          </div>
        )}
        <button className="btn wide" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

function RefundPayment({ me, order, payment, busy, error, onRefund, onCancel }: {
  me: Me; order: Order; payment: Payment; busy: boolean; error: string | null;
  onRefund: (amountPence: number, reason: string, approverPin?: string) => void; onCancel: () => void;
}) {
  const left = payment.amount_pence - (payment.refunded_pence ?? 0);
  const [entry, setEntry] = useState('');
  const [reason, setReason] = useState<string | null>(null);
  const amount = entry ? Number(entry) : left;
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  const ok = amount > 0 && amount <= left;
  void order;

  if (reason && !manager) {
    return (
      <div className="overlay">
        <div className="dialog">
          <PinPad title="Manager PIN" hint={`Refund ${money(amount)} to ${tenderName(payment.tender).toLowerCase()}: ${reason}`}
            error={error} busy={busy} onSubmit={(pin) => onRefund(amount, reason, pin)} onCancel={onCancel} />
        </div>
      </div>
    );
  }

  return (
    <div className="overlay">
      <div className="dialog refund">
        <div className="pin-title">Refund {tenderName(payment.tender).toLowerCase()} payment</div>
        <div className="pin-hint">Up to {money(left)}. {payment.tender === 'card' ? 'Goes back to the same card through Dojo.' : payment.tender === 'cash' ? 'Hand the cash back from the drawer.' : 'Goes back onto the same Leat gift card or balance.'} {manager ? 'Recorded under your name.' : 'A manager will need to approve.'}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="pay-cols">
          <div>
            <div className="tendered">Refund {money(ok ? amount : 0)}{!ok && entry ? ' (too much)' : ''}</div>
            <div className="keys small-keys">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
                <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7)))}>{k}</button>
              ))}
            </div>
            <div className="muted small">Leave blank to refund the full {money(left)}.</div>
          </div>
          <div className="reasons">
            {REFUND_REASONS.map((r) => (
              <button key={r} className="btn wide" disabled={busy || !ok} onClick={() => (manager ? onRefund(amount, r) : setReason(r))}>{r}</button>
            ))}
          </div>
        </div>
        <button className="btn wide" onClick={onCancel}>Back</button>
      </div>
    </div>
  );
}
