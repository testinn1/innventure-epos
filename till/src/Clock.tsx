import { useEffect, useState } from 'react';
import { api } from './api';
import { PinPad } from './PinPad';

type Kind = 'start' | 'break_start' | 'break_finish' | 'finish';
const LABEL: Record<Kind, string> = { start: 'Clock in', break_start: 'Start break', break_finish: 'End break', finish: 'Clock out' };
const DONE: Record<Kind, string> = { start: 'clocked in', break_start: 'on a break', break_finish: 'back from break', finish: 'clocked out' };
const hhmm = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');

/** Clock in and out with a PIN. The time is the server's; it goes to Workforce from there. */
export function Clock({ onClose }: { onClose: () => void }) {
  const [pin, setPin] = useState<string | null>(null);
  const [who, setWho] = useState<{ name: string; state: 'out' | 'in' | 'break'; shift_start: string | null; actions: Kind[] } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [onShift, setOnShift] = useState<{ name: string; state: string; shift_start: string }[]>([]);
  const [key] = useState(() => crypto.randomUUID());

  useEffect(() => { api.clockedIn().then((r) => setOnShift(r.staff), () => {}); }, [done]);
  useEffect(() => { if (!done) return; const t = setTimeout(onClose, 4000); return () => clearTimeout(t); }, [done, onClose]);

  const lookUp = async (p: string) => {
    setBusy(true); setError(null);
    try { setWho(await api.clockWho(p)); setPin(p); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };
  const clock = async (kind: Kind) => {
    if (!pin) return;
    setBusy(true); setError(null);
    try {
      const r = await api.clock(pin, kind, key);
      setDone(`${r.name}, you're ${DONE[kind]} at ${hhmm(r.at)}.`);
    } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };

  return (
    <div className="overlay">
      <div className="dialog clock">
        {done ? <div className="clock-done">{done}</div>
          : who ? (
            <div className="clock-who">
              <div className="pin-title">{who.name}</div>
              <div className="pin-hint">{who.state === 'out' ? 'Not clocked in' : who.state === 'break' ? 'On a break' : `Clocked in since ${hhmm(who.shift_start)}`}</div>
              {error && <div className="pin-error" role="alert">{error}</div>}
              <div className="clock-actions">
                {who.actions.map((a, i) => <button key={a} className={`btn wide big-btn ${i === 0 ? 'primary' : ''}`} disabled={busy} onClick={() => clock(a)}>{LABEL[a]}</button>)}
              </div>
              <button className="btn wide" onClick={onClose}>Cancel</button>
            </div>
          ) : (
            <PinPad title="Clock in or out" hint="Enter your PIN" error={error} busy={busy} onSubmit={lookUp} onCancel={onClose} />
          )}
        {onShift.length > 0 && <div className="clock-onshift">
          <div className="side-head">On shift now</div>
          {onShift.map((s) => <div key={s.name} className="row small"><span>{s.name}</span><span className="muted">{s.state === 'break' ? 'on break' : `since ${hhmm(s.shift_start)}`}</span></div>)}
        </div>}
      </div>
    </div>
  );
}
