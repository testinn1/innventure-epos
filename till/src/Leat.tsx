import { useEffect, useState } from 'react';
import { api, money, type LeatCustomer, type LeatReward, type Order } from './api';

/** A card number, QR value or code: what a scanner or a person types. */
const okCode = (s: string) => /^[A-Za-z0-9_-]{3,64}$/.test(s.trim());
const errText = (e: unknown) => (e instanceof Error ? e.message : 'Leat did not answer');

/**
 * The guest's Leat account on this bill: find them by card, QR or email, then use a reward or
 * a voucher. Points are added by the server once the bill is paid.
 */
export function LeatPanel({ order, onOrder, onClose }: { order: Order; onOrder: (o: Order) => void; onClose: () => void }) {
  const [customer, setCustomer] = useState<LeatCustomer | null>(null);
  const [loading, setLoading] = useState(!!order.leat_contact_uuid);
  const [query, setQuery] = useState('');
  const [voucher, setVoucher] = useState('');
  const [pickLine, setPickLine] = useState<{ kind: 'reward'; reward: LeatReward } | { kind: 'voucher'; code: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!order.leat_contact_uuid) return;
    api.leatCustomer(order.id).then((r) => setCustomer(r.customer)).catch((e) => setError(errText(e))).finally(() => setLoading(false));
  }, [order.id, order.leat_contact_uuid]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const find = () => run(async () => {
    const q = query.trim();
    const found = await api.leatFind(q.includes('@') ? { email: q } : { code: q });
    const r = await api.leatAttach(order.id, found.uuid);
    onOrder(r.order); setCustomer(r.customer); setQuery('');
  });
  const useReward = (reward: LeatReward, lineId?: string) => run(async () => {
    if (reward.scope === 'line' && !lineId) { setPickLine({ kind: 'reward', reward }); return; }
    onOrder(await api.leatReward(order.id, reward.uuid, lineId)); setPickLine(null);
    setCustomer((await api.leatCustomer(order.id)).customer);
  });
  const useVoucher = (code: string, lineId?: string) => run(async () => {
    try { onOrder(await api.leatVoucher(order.id, code.trim(), lineId)); setVoucher(''); setPickLine(null); }
    catch (e) {
      // A voucher for one item: ask which item, then try again.
      if (!lineId && /Choose the item/.test(errText(e))) { setPickLine({ kind: 'voucher', code }); return; }
      throw e;
    }
  });

  const live = order.lines.filter((l) => l.status !== 'voided');
  if (pickLine) {
    return (
      <div className="overlay"><div className="dialog">
        <div className="pin-title">Which item is it for?</div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="list-btns">
          {live.map((l) => (
            <button key={l.id} className="btn wide" disabled={busy}
              onClick={() => (pickLine.kind === 'reward' ? useReward(pickLine.reward, l.id) : useVoucher(pickLine.code, l.id))}>
              {l.qty} × {l.name} <span className="muted">{money(l.line_total_pence)}</span>
            </button>
          ))}
        </div>
        <button className="btn wide" onClick={() => setPickLine(null)}>Back</button>
      </div></div>
    );
  }

  return (
    <div className="overlay"><div className="dialog leat">
      <div className="pin-title">Leat</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      {loading ? <div className="muted">Looking up the guest…</div> : customer ? (
        <>
          <div className="leat-card">
            <div><b>{customer.label}</b></div>
            <div className="leat-figs">
              <span>{customer.credits.toLocaleString()} points</span>
              {customer.prepaidPence > 0 && <span>{money(customer.prepaidPence)} prepaid</span>}
            </div>
            <div className="muted small">Points for this bill are added when it is paid.</div>
          </div>
          <div className="side-head">Rewards</div>
          {customer.rewards.length === 0 ? <div className="muted small">No rewards set up for the tills yet.</div> : (
            <div className="list-btns">
              {customer.rewards.map((r) => (
                <button key={r.uuid} className="btn wide" disabled={busy || !r.affordable || order.status !== 'open'} onClick={() => useReward(r)}>
                  {r.title} <span className="muted">{r.requiredCredits.toLocaleString()} points{r.affordable ? '' : ' · not enough yet'}</span>
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="pin-hint">Scan the guest's Leat card or app QR code, or type their email.</div>
          <input className="text-input" autoFocus value={query} placeholder="Card, QR code or email" maxLength={120}
            onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && query.trim()) find(); }} />
          <button className="btn primary wide" disabled={busy || !(okCode(query) || /^\S+@\S+\.\S+$/.test(query.trim()))} onClick={find}>Find guest</button>
        </>
      )}
      <div className="side-head">Voucher</div>
      <div className="row-btns">
        <input className="text-input" value={voucher} placeholder="Scan or type a voucher code" maxLength={64}
          onChange={(e) => setVoucher(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && okCode(voucher)) useVoucher(voucher); }} />
        <button className="btn primary" disabled={busy || !okCode(voucher) || order.status !== 'open'} onClick={() => useVoucher(voucher)}>Use voucher</button>
      </div>
      <div className="muted small">A voucher is only used up in Leat once the bill is paid. Removing the discount gives it back.</div>
      <div className="row-btns">
        {customer && <button className="btn wide" disabled={busy}
          onClick={() => run(async () => { const r = await api.leatAttach(order.id, null); onOrder(r.order); setCustomer(null); })}>Remove guest</button>}
        <button className="btn wide" onClick={onClose}>Done</button>
      </div>
    </div></div>
  );
}

/** Paying with a Leat gift card or the guest's prepaid balance, from the pay screen. */
export function LeatPay({ order, amount, onPaid, onBack }: { order: Order; amount: number; onPaid: (o: Order) => void; onBack: () => void }) {
  const [mode, setMode] = useState<'giftcard' | 'prepaid' | null>(null);
  const [code, setCode] = useState('');
  const [card, setCard] = useState<{ balancePence: number; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const take = card ? Math.min(amount, card.balancePence) : amount;
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">Gift card or prepaid · {money(amount)}</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      {mode === null && (
        <div className="list-btns">
          <button className="btn wide big-btn" onClick={() => setMode('giftcard')}>Leat gift card</button>
          <button className="btn wide big-btn" disabled={!order.leat_contact_uuid} onClick={() => setMode('prepaid')}>
            Prepaid balance {order.leat_contact_label ? `· ${order.leat_contact_label}` : '· add the guest in Leat first'}
          </button>
        </div>
      )}
      {mode === 'giftcard' && (
        <>
          {!card ? (
            <>
              <input className="text-input" autoFocus value={code} placeholder="Scan or type the gift card" maxLength={64}
                onChange={(e) => setCode(e.target.value)} />
              <button className="btn primary wide" disabled={busy || !okCode(code)}
                onClick={() => run(async () => {
                  const g = await api.giftcardCheck(code.trim());
                  if (!g.active) throw new Error('That gift card is not active');
                  if (g.balancePence <= 0) throw new Error('That gift card has nothing left on it');
                  setCard(g);
                })}>Check balance</button>
            </>
          ) : (
            <>
              <div className="pin-hint">Gift card {card.label} has {money(card.balancePence)}.</div>
              <button className="btn primary wide big-btn" disabled={busy}
                onClick={() => run(async () => onPaid(await api.giftcardPay(order.id, code.trim(), take)))}>
                Take {money(take)}{take < amount ? ` (leaves ${money(amount - take)} to pay)` : ''}
              </button>
            </>
          )}
        </>
      )}
      {mode === 'prepaid' && (
        <button className="btn primary wide big-btn" disabled={busy}
          onClick={() => run(async () => onPaid(await api.prepaidPay(order.id, amount)))}>
          Take {money(amount)} from prepaid balance
        </button>
      )}
      <div className="muted small">The bill is only paid once Leat confirms. If Leat doesn't answer, a manager checks it in Leat before taking it again.</div>
      <button className="btn wide" onClick={() => (mode ? (setMode(null), setCard(null), setError(null)) : onBack())}>Back</button>
    </div></div>
  );
}
