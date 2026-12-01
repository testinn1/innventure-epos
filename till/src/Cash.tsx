import { useEffect, useState } from 'react';
import { api, money, type CashPosition, type Me } from './api';
import { PinPad } from './PinPad';

type Kind = 'float' | 'lift' | 'paid_out';
const LABEL: Record<Kind, string> = { float: 'Float in', lift: 'Cash lift', paid_out: 'Paid out' };
const HINT: Record<Kind, string> = {
  float: 'Cash put in the drawer to start trading, or to top it up.',
  lift: 'Cash taken out to the safe. A slip prints for the bag.',
  paid_out: 'Cash spent from the drawer. Keep the receipt with the slip.',
};
const PAID_OUT_REASONS = ['Milk', 'Ice', 'Cleaning supplies', 'Window cleaner', 'Delivery tip'];

/** Float, lifts and paid outs. Supervisors and managers do them; others need one's PIN. */
export function Cash({ me, onClose, onToast }: { me: Me; onClose: () => void; onToast: (t: string) => void }) {
  const senior = me.staff.role !== 'team';
  const [pos, setPos] = useState<CashPosition | null>(null);
  const [kind, setKind] = useState<Kind>('float');
  const [entry, setEntry] = useState('');
  const [reason, setReason] = useState('');
  const [askPin, setAskPin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per movement, kept through retries, so a double tap never records it twice.
  const [moveKey, setMoveKey] = useState(() => crypto.randomUUID());

  useEffect(() => { if (senior) api.cash().then(setPos, (e: Error) => setError(e.message)); }, [senior]);

  const amount = entry ? Number(entry) : 0;
  const ok = amount > 0 && (kind !== 'paid_out' || reason.trim().length >= 2);

  const submit = async (pin?: string) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const r = await api.cashMove({ idempotencyKey: moveKey, kind, amountPence: amount, reason: reason.trim() || undefined, approverPin: pin });
      if (senior) setPos(r);
      setEntry(''); setReason(''); setAskPin(false); setMoveKey(crypto.randomUUID());
      onToast(`${LABEL[kind]} ${money(amount)} recorded${r.printed ? '; slip printing' : ''}.`);
      if (!senior) onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
      setAskPin(false);
    } finally { setBusy(false); }
  };

  if (askPin) {
    return <div className="overlay"><div className="dialog">
      <PinPad title="Supervisor or manager PIN" hint={`${LABEL[kind]} ${money(amount)}${reason ? `: ${reason}` : ''}`} error={error} busy={busy}
        onSubmit={(pin) => submit(pin)} onCancel={() => setAskPin(false)} />
    </div></div>;
  }

  return (
    <div className="overlay">
      <div className="dialog cash">
        <div className="pin-title">Cash</div>
        {pos && <div className="cash-figs">
          <div><span>Should be in drawer</span><b>{money(pos.in_drawer_pence)}</b></div>
          <div><span>Float</span><b>{money(pos.float_pence)}</b></div>
          <div><span>Cash sales</span><b>{money(pos.cash_sales_pence)}</b></div>
          <div><span>Lifted</span><b>{money(pos.lifts_pence)}</b></div>
          <div><span>Paid out</span><b>{money(pos.paid_outs_pence)}</b></div>
        </div>}
        {error && <div className="pin-error" role="alert">{error}</div>}

        <div className="seg">
          {(['float', 'lift', 'paid_out'] as Kind[]).map((k) => (
            <button key={k} className={`seg-btn ${k === kind ? 'on' : ''}`} onClick={() => { setKind(k); setError(null); setMoveKey(crypto.randomUUID()); }}>{LABEL[k]}</button>
          ))}
        </div>
        <div className="pin-hint">{HINT[kind]}{kind === 'float' && (pos?.standard_float_pence ?? 0) > 0 ? ` The standard ${money(pos!.standard_float_pence!)} float carries over at each Z read, so only top-ups go here.` : ''}</div>

        <div className="pay-cols">
          <div>
            <div className="tendered">{money(amount)}</div>
            <div className="keys small-keys">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
                <button key={k} className="key" onClick={() => { setMoveKey(crypto.randomUUID()); setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7))); }}>{k}</button>
              ))}
            </div>
          </div>
          <div>
            {kind === 'paid_out' && <>
              <div className="reasons">
                {PAID_OUT_REASONS.map((r) => <button key={r} className={`btn wide ${reason === r ? 'primary' : ''}`} onClick={() => setReason(r)}>{r}</button>)}
              </div>
              <input className="text-input" value={reason} maxLength={120} placeholder="Or type what it was for" onChange={(e) => setReason(e.target.value)} />
            </>}
            <button className="btn primary wide big-btn" disabled={busy || !ok} onClick={() => (senior ? submit() : setAskPin(true))}>
              {LABEL[kind]} {money(amount)}{senior ? '' : ' (PIN)'}
            </button>
          </div>
        </div>

        {pos && pos.movements.length > 0 && (
          <div className="cash-moves">
            {pos.movements.slice(0, 6).map((m) => (
              <div key={m.id} className="row small">
                <span>{new Date(m.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} · {LABEL[m.kind]}{m.reason ? `: ${m.reason}` : ''} · {m.by_name}{m.approved_name ? ` (ok ${m.approved_name})` : ''}</span>
                <span>{m.kind === 'float' ? '' : '−'}{money(m.amount_pence)}</span>
              </div>
            ))}
          </div>
        )}
        <button className="btn wide" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
