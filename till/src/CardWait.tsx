import { useEffect, useRef, useState } from 'react';
import { api, money, type CardAttempt, type CardResult, type Me, type Order } from './api';
import { PinPad } from './PinPad';

/**
 * Shown while the Dojo card machine has the payment. The till keeps asking the server how it
 * is going; the server checks with Dojo. The till cannot mark a card payment as paid itself.
 */
export function CardWait({ me, attempt: first, onApproved, onBack }: {
  me: Me;
  attempt: CardAttempt;
  onApproved: (o: Order) => void;
  onBack: () => void;
}) {
  const [attempt, setAttempt] = useState(first);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [askPin, setAskPin] = useState(false);
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  const done = useRef(false);

  const take = (r: CardResult) => {
    setAttempt(r.attempt);
    setProblem(null);
    setNotice(r.notice ?? null);
    if (r.attempt.status === 'approved' && r.order && !done.current) {
      done.current = true;
      onApproved(r.order);
    }
  };

  useEffect(() => {
    if (!['started', 'signature', 'unknown'].includes(attempt.status)) return;
    let stop = false;
    const tick = async () => {
      try { if (!stop) take(await api.cardStatus(attempt.id)); }
      catch (e) { if (!stop) setProblem(e instanceof Error ? e.message : 'Lost touch with the server, still trying'); }
    };
    // In doubt, keep asking Dojo, but less often.
    const t = setInterval(tick, attempt.status === 'unknown' ? 5000 : 1200);
    return () => { stop = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt.id, attempt.status]);

  const act = async (fn: () => Promise<CardResult>) => {
    if (busy) return;
    setBusy(true);
    try { take(await fn()); } catch (e) { setProblem(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };

  const live = attempt.status === 'started' || attempt.status === 'signature' || attempt.status === 'unknown';

  if (askPin) {
    return (
      <div className="overlay">
        <div className="dialog">
          <PinPad title="Manager PIN" hint={`Confirm the card machine shows ${money(attempt.amount_pence)} approved`} error={problem} busy={busy}
            onSubmit={(pin) => act(async () => { const r = await api.cardConfirmPaid(attempt.id, pin); setAskPin(false); return r; })}
            onCancel={() => { setAskPin(false); setProblem(null); }} />
        </div>
      </div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog centre-text card-wait">
        <div className="pin-title">Card {money(attempt.amount_pence)}</div>
        {problem && <div className="pin-error" role="alert">{problem}</div>}
        {notice && <div className="pin-hint" role="status">{notice}</div>}

        {attempt.status === 'started' && <>
          <div className="spinner" aria-hidden="true" />
          <div className="card-prompt">{attempt.prompt ?? 'Waiting for the guest to tap, insert or swipe their card on the card machine.'}</div>
          <button className="btn wide" disabled={busy} onClick={() => act(() => api.cardCancel(attempt.id))}>Cancel card payment</button>
        </>}

        {attempt.status === 'signature' && <>
          <div className="signature-note">Ask the guest to sign the slip, then check the signature matches the back of the card.</div>
          <div className="row-btns">
            <button className="btn danger wide" disabled={busy} onClick={() => act(() => api.cardSignature(attempt.id, false))}>Does not match</button>
            <button className="btn primary wide" disabled={busy} onClick={() => act(() => api.cardSignature(attempt.id, true))}>Signature matches</button>
          </div>
        </>}

        {attempt.status === 'unknown' && <>
          <div className="pin-error" role="alert">Not sure if the card was charged</div>
          <div className="signature-note">Dojo lost touch with the card machine. Look at the machine's screen or its last slip. The bill stays open until this is settled; the server keeps checking with Dojo meanwhile.</div>
          <div className="row-btns">
            <button className="btn wide" disabled={busy} onClick={() => act(() => api.cardNotPaid(attempt.id))}>Not charged</button>
            <button className="btn primary wide" disabled={busy} onClick={() => (manager ? act(() => api.cardConfirmPaid(attempt.id)) : setAskPin(true))}>
              Approved on machine{manager ? '' : ' (manager)'}
            </button>
          </div>
        </>}

        {attempt.status === 'approved' && <div className="change">Approved</div>}

        {!live && attempt.status !== 'approved' && <>
          <div className="pin-error" role="alert">
            {attempt.status === 'declined' ? 'Card declined. Nothing has been charged.' :
             attempt.status === 'cancelled' ? 'Card payment cancelled. Nothing has been charged.' :
             attempt.detail ?? 'The card payment did not go through.'}
          </div>
          <button className="btn primary wide" onClick={onBack}>Back to payment</button>
        </>}
      </div>
    </div>
  );
}
