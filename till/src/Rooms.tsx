import { useEffect, useRef, useState } from 'react';
import { api, canApprove, money, type CardHold, type HoldResult, type Me, type Order } from './api';
import { PinPad } from './PinPad';

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

/** Check-in: open the room's bill and hold an amount on the guest's card. */
export function CheckIn({ onDone, onCancel }: { onDone: (r: HoldResult) => void; onCancel: () => void }) {
  const [room, setRoom] = useState('');
  const [guest, setGuest] = useState('');
  const [ref, setRef] = useState('');
  const [nights, setNights] = useState(1);
  const [entry, setEntry] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hold = entry ? Number(entry) : 0;
  const ok = room.trim() && guest.trim().length >= 2 && (hold === 0 || hold >= 100);
  const go = async () => {
    setBusy(true); setError(null);
    try { onDone(await api.checkIn({ room: room.trim(), guest: guest.trim(), ...(ref.trim() ? { bookingRef: ref.trim() } : {}), nights, holdPence: hold })); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">Check in</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="row-btns">
        <input className="text-input" value={room} maxLength={20} placeholder="Room" onChange={(e) => setRoom(e.target.value)} autoFocus />
        <input className="text-input" value={guest} maxLength={80} placeholder="Guest name" onChange={(e) => setGuest(e.target.value)} />
      </div>
      <input className="text-input" value={ref} maxLength={60} placeholder="eviivo booking reference (optional)" onChange={(e) => setRef(e.target.value)} />
      <div className="row-btns">
        <span className="pin-hint">Nights</span>
        <button className="btn" onClick={() => setNights((n) => Math.max(1, n - 1))}>−</button>
        <b>{nights}</b>
        <button className="btn" onClick={() => setNights((n) => Math.min(60, n + 1))}>+</button>
      </div>
      <div className="pin-hint">Hold on the card (the stay plus extras). Nothing is taken now. {nights > 5 ? 'Card holds last 6 days at most: take payment part-way through longer stays.' : ''}</div>
      <div className="tendered">{money(hold)}</div>
      <div className="keys small-keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
          <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7)))}>{k}</button>
        ))}
      </div>
      <div className="row-btns">
        <button className="btn wide" onClick={onCancel}>Cancel</button>
        <button className="btn primary wide" disabled={!ok || busy} onClick={go}>{hold ? `Hold ${money(hold)} on the card` : 'Check in without a hold'}</button>
      </div>
    </div></div>
  );
}

/** Waits for the card machine to take the hold. */
export function HoldWait({ hold: first, onDone, onClose }: { hold: CardHold; onDone: (o: Order) => void; onClose: () => void }) {
  const [hold, setHold] = useState(first);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const done = useRef(false);
  const take = (r: HoldResult) => {
    if (!r.hold) return;
    setHold(r.hold); setProblem(null);
    if (r.hold.status === 'held' && !done.current) { done.current = true; onDone(r.order); }
  };
  useEffect(() => {
    if (!['started', 'signature'].includes(hold.status)) return;
    let stop = false;
    const t = setInterval(async () => {
      try { if (!stop) take(await api.holdStatus(hold.id)); } catch (e) { if (!stop) setProblem(errText(e)); }
    }, 1200);
    return () => { stop = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold.id, hold.status]);
  const act = async (fn: () => Promise<HoldResult>) => {
    if (busy) return;
    setBusy(true);
    try { take(await fn()); } catch (e) { setProblem(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="overlay"><div className="dialog centre-text card-wait">
      <div className="pin-title">Card hold {money(hold.asked_pence)}</div>
      {problem && <div className="pin-error" role="alert">{problem}</div>}
      {hold.status === 'started' && <>
        <div className="spinner" aria-hidden="true" />
        <div className="card-prompt">{hold.prompt ?? 'Waiting for the guest to put their card on the card machine.'}</div>
        <button className="btn wide" disabled={busy} onClick={() => act(() => api.holdCancel(hold.id))}>Cancel</button>
      </>}
      {hold.status === 'signature' && <>
        <div className="signature-note">Ask the guest to sign the slip, then check the signature matches the card.</div>
        <div className="row-btns">
          <button className="btn wide danger" disabled={busy} onClick={() => act(() => api.holdSignature(hold.id, false))}>Doesn't match</button>
          <button className="btn primary wide" disabled={busy} onClick={() => act(() => api.holdSignature(hold.id, true))}>Signature matches</button>
        </div>
      </>}
      {['declined', 'cancelled', 'failed'].includes(hold.status) && <>
        <div className="pin-error">{hold.status === 'declined' ? 'Card declined' : hold.detail ?? 'The hold was not taken'}</div>
        <div className="pin-hint">The room's bill is open. Try another card from the bill's Functions (Hold card), or take payment the usual way.</div>
        <button className="btn primary wide" onClick={onClose}>OK</button>
      </>}
    </div></div>
  );
}

/** The hold on a room bill, shown on the bill. */
export function HoldTag({ order }: { order: Order }) {
  const h = order.hold;
  if (order.order_type !== 'room') return null;
  return (
    <div className="muted small">
      {order.room_guest}{order.room_booking_ref ? ` · ${order.room_booking_ref}` : ''}
      {h?.status === 'held' && <> · <b>Card held {money(h.held_pence)}</b> until {day(h.expires_at)}{new Date(h.expires_at).getTime() - Date.now() < 86400000 ? ' (expires soon: take payment)' : ''}</>}
      {h?.status === 'taken' && <> · {money(h.captured_pence ?? 0)} taken from card hold</>}
    </div>
  );
}

/** Lets a hold go without taking it. Manager only. */
export function ReleaseHold({ me, order, error, onRelease, onCancel }: {
  me: Me; order: Order; error: string | null; onRelease: (reason: string, pin?: string) => void; onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState(false);
  const manager = me.staff.role === 'manager' || me.staff.role === 'admin';
  if (pin) return <div className="overlay"><div className="dialog"><PinPad title="Manager PIN" hint={`Let go the ${money(order.hold?.held_pence ?? 0)} card hold: ${reason}`} error={error}
    onSubmit={(p) => onRelease(reason, p)} onCancel={() => setPin(false)} /></div></div>;
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">Let the card hold go</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="pin-hint">Gives the guest's {money(order.hold?.held_pence ?? 0)} back on their card without taking anything. Only if they have paid another way or not stayed. Needs a manager; recorded in the journal.</div>
      <input className="text-input" value={reason} maxLength={140} placeholder="Why" onChange={(e) => setReason(e.target.value)} autoFocus />
      <div className="row-btns">
        <button className="btn wide" onClick={onCancel}>Back</button>
        <button className="btn danger wide" disabled={reason.trim().length < 3} onClick={() => (manager ? onRelease(reason.trim()) : setPin(true))}>Let it go</button>
      </div>
      {!canApprove(me.staff.role) && <div className="muted small">A manager will need to enter their PIN.</div>}
    </div></div>
  );
}

/** A hold for a room bill opened without one, or after a card was declined. */
export function AddHold({ order, error, onStart, onCancel }: { order: Order; error: string | null; onStart: (pence: number, nights: number) => void; onCancel: () => void }) {
  const [entry, setEntry] = useState('');
  const [nights, setNights] = useState(1);
  const pence = entry ? Number(entry) : 0;
  return (
    <div className="overlay"><div className="dialog">
      <div className="pin-title">Hold a card · Room {order.table_label}</div>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="row-btns">
        <span className="pin-hint">Nights left</span>
        <button className="btn" onClick={() => setNights((n) => Math.max(1, n - 1))}>−</button><b>{nights}</b>
        <button className="btn" onClick={() => setNights((n) => Math.min(60, n + 1))}>+</button>
      </div>
      <div className="tendered">{money(pence)}</div>
      <div className="keys small-keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
          <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, 7)))}>{k}</button>
        ))}
      </div>
      <div className="row-btns">
        <button className="btn wide" onClick={onCancel}>Cancel</button>
        <button className="btn primary wide" disabled={pence < 100} onClick={() => onStart(pence, nights)}>Hold {money(pence)}</button>
      </div>
    </div></div>
  );
}
