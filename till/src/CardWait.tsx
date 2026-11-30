import { useEffect, useRef, useState } from 'react';
import { api, money, type CardAttempt, type Order } from './api';

/**
 * Shown while the Dojo card machine has the payment. The till keeps asking the server how it
 * is going; the server checks with Dojo. The till cannot mark a card payment as paid itself.
 */
export function CardWait({ attempt: first, onApproved, onBack }: {
  attempt: CardAttempt;
  onApproved: (o: Order) => void;
  onBack: () => void;
}) {
  const [attempt, setAttempt] = useState(first);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const done = useRef(false);

  const take = (r: { attempt: CardAttempt; order?: Order }) => {
    setAttempt(r.attempt);
    setProblem(null);
    if (r.attempt.status === 'approved' && r.order && !done.current) {
      done.current = true;
      onApproved(r.order);
    }
  };

  useEffect(() => {
    if (!['started', 'signature'].includes(attempt.status)) return;
    let stop = false;
    const tick = async () => {
      try { if (!stop) take(await api.cardStatus(attempt.id)); }
      catch (e) { if (!stop) setProblem(e instanceof Error ? e.message : 'Lost touch with the server, still trying'); }
    };
    const t = setInterval(tick, 1500);
    return () => { stop = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt.id, attempt.status]);

  const act = async (fn: () => Promise<{ attempt: CardAttempt; order?: Order }>) => {
    if (busy) return;
    setBusy(true);
    try { take(await fn()); } catch (e) { setProblem(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };

  const live = attempt.status === 'started' || attempt.status === 'signature';
  return (
    <div className="overlay">
      <div className="dialog centre-text card-wait">
        <div className="pin-title">Card {money(attempt.amount_pence)}</div>
        {problem && <div className="pin-error" role="alert">{problem}</div>}

        {attempt.status === 'started' && <>
          <div className="spinner" aria-hidden="true" />
          <div>Waiting for the guest to tap, insert or swipe their card on the card machine.</div>
          <button className="btn wide" disabled={busy} onClick={() => act(() => api.cardCancel(attempt.id))}>Cancel card payment</button>
        </>}

        {attempt.status === 'signature' && <>
          <div className="signature-note">Ask the guest to sign the slip, then check the signature matches the back of the card.</div>
          <div className="row-btns">
            <button className="btn danger wide" disabled={busy} onClick={() => act(() => api.cardSignature(attempt.id, false))}>Does not match</button>
            <button className="btn primary wide" disabled={busy} onClick={() => act(() => api.cardSignature(attempt.id, true))}>Signature matches</button>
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
