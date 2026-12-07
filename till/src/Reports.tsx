import { useEffect, useState } from 'react';
import { api, money, type Me, type Totals, type ZReport } from './api';

// X read for supervisors; Z read (close the day) for managers. The cash is counted blind:
// the till does not show how much cash it expects until the count has been entered.
export function Reports({ me, onClose }: { me: Me; onClose: () => void }) {
  const [x, setX] = useState<Totals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<'x' | 'count' | 'done'>('x');
  const [counted, setCounted] = useState('');
  const [reason, setReason] = useState('');
  const [needReason, setNeedReason] = useState(false);
  const [z, setZ] = useState<ZReport | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const isManager = me.staff.role === 'manager' || me.staff.role === 'admin';

  useEffect(() => { api.xRead().then(setX).catch((e) => setError(e.message)); }, []);
  const go = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };
  const pence = counted ? Number(counted) : 0;

  return (
    <div className="overlay">
      <div className="dialog reports">
        <div className="reports-head">
          <div className="pin-title">{step === 'done' ? `Z read ${z?.number} done` : step === 'count' ? 'Close the day: count the cash' : 'Today so far (X read)'}</div>
          <button className="btn ghost small-btn" onClick={onClose}>Close</button>
        </div>
        {error && <div className="pin-error" role="alert">{error}</div>}
        {note && <div className="ok-note">{note}</div>}

        {step === 'x' && x && (<>
          <Figures t={x} />
          {x.open_bills > 0 && <div className="pin-hint">{x.open_bills} bill{x.open_bills > 1 ? 's are' : ' is'} still open. Close them before the Z read.</div>}
          <div className="row-btns">
            <button className="btn wide" disabled={busy} onClick={() => go(async () => { await api.printX(); setNote('X read sent to the printer'); })}>Print X read</button>
            {isManager && <button className="btn primary wide" disabled={busy || x.open_bills > 0} onClick={() => setStep('count')}>Close the day (Z read)</button>}
          </div>
        </>)}

        {step === 'count' && (<>
          <div className="pin-hint">Count the cash in the drawer, take away the float, and enter what is left. The till only shows what it expected once you have entered your count.</div>
          <div className="tendered">Counted {money(pence)}</div>
          <div className="keys small-keys">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
              <button key={k} className="key" onClick={() => setCounted((c) => (k === '⌫' ? c.slice(0, -1) : (c + k).replace(/^0+/, '').slice(0, 8)))}>{k}</button>
            ))}
          </div>
          {needReason && <input className="code small-input" placeholder="Why is the cash different? (required)" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />}
          <div className="row-btns">
            <button className="btn wide" onClick={() => setStep('x')}>Back</button>
            <button className="btn primary wide" disabled={busy || (needReason && reason.trim().length < 3)} onClick={() => go(async () => {
              try {
                setZ(await api.zRead(pence, needReason ? reason : undefined));
                setStep('done');
              } catch (e) {
                if (e instanceof Error && /different: give a reason/i.test(e.message)) { setNeedReason(true); throw new Error(e.message.replace(': give a reason', '. Give a reason to finish the Z read.')); }
                throw e;
              }
            })}>Finish Z read</button>
          </div>
        </>)}

        {step === 'done' && z && (<>
          <Figures t={z.totals} />
          <div className="zcash">
            <div className="row"><span>Cash expected</span><span>{money(z.cash_expected)}</span></div>
            <div className="row"><span>Cash counted</span><span>{money(z.cash_counted)}</span></div>
            <div className={`row big ${z.variance === 0 ? '' : 'bad'}`}><span>Difference</span><span>{z.variance < 0 ? '-' : ''}{money(Math.abs(z.variance))}</span></div>
            {(z.float_left ?? 0) > 0 && <>
              <div className="row big"><span>Leave in drawer (float)</span><span>{money(z.float_left!)}</span></div>
              <div className="row big"><span>Bank</span><span>{money(z.to_bank ?? 0)}</span></div>
            </>}
          </div>
          <div className="pin-hint">{z.printed ? 'The Z read has been sent to the receipt printer.' : 'No receipt printer is set up, so the Z read was not printed. It is saved in the back office.'} The next period starts now{(z.float_left ?? 0) > 0 ? `, with the ${money(z.float_left!)} float already in` : ''}.</div>
          <button className="btn primary wide" onClick={onClose}>Done</button>
        </>)}
      </div>
    </div>
  );
}

function Figures({ t }: { t: Totals }) {
  const cash = t.payments.find((p) => p.tender === 'cash')?.pence ?? 0;
  const card = t.payments.filter((p) => p.tender === 'card' || p.tender === 'card_manual').reduce((s, p) => s + p.pence, 0);
  const manual = t.payments.find((p) => p.tender === 'card_manual');
  const leat = t.payments.filter((p) => p.tender === 'giftcard' || p.tender === 'prepaid').reduce((s, p) => s + p.pence, 0);
  const vat = t.vat.reduce((s, v) => s + v.vat_pence, 0);
  return (
    <div className="figures">
      <div className="fig big"><span>Takings</span><b>{money(t.total_pence)}</b></div>
      <div className="fig"><span>Bills</span><b>{t.bills}</b></div>
      <div className="fig"><span>Card</span><b>{money(card)}</b></div>
      {manual && <div className="fig"><span>of which card offline</span><b>{manual.count} · {money(manual.pence)}</b></div>}
      <div className="fig"><span>Cash</span><b>{money(cash)}</b></div>
      {leat > 0 && <div className="fig"><span>Gift card / prepaid</span><b>{money(leat)}</b></div>}
      <div className="fig"><span>Service charge</span><b>{money(t.service_pence)}</b></div>
      <div className="fig"><span>VAT</span><b>{money(vat)}</b></div>
      <div className="fig"><span>Voids</span><b>{t.voids.count} · {money(t.voids.pence)}</b></div>
      <div className="fig"><span>No sales</span><b>{t.no_sales}</b></div>
      <div className="fig"><span>Discounts</span><b>{money(t.discounts_pence ?? 0)}</b></div>
      <div className="fig"><span>Refunds</span><b>{money(t.refunds_pence ?? 0)}</b></div>
      <div className="fig"><span>Card tips</span><b>{money(t.gratuity_pence ?? 0)}</b></div>
      <div className="fig"><span>Float · lifts · paid out</span><b>{money(t.float_pence ?? 0)} · {money(t.lifts_pence ?? 0)} · {money(t.paid_outs_pence ?? 0)}</b></div>
      <div className="fig"><span>Cash expected</span><b>{money(t.cash_pence)}</b></div>
    </div>
  );
}
