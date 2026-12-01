import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, forgetDevice, savedDevice, setSession, type Me } from './api';
import { PinPad } from './PinPad';
import { Clock } from './Clock';
import { Kitchen } from './Kitchen';
import { Till } from './Till';

const IDLE_SIGN_OUT_MS = 90_000;

export function App() {
  const [enrolled, setEnrolled] = useState(() => savedDevice() !== null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signOut = useCallback(async () => {
    await api.signOut();
    setSession(null);
    setMe(null);
  }, []);

  // Sign out automatically when the till is left alone, so nobody rings things in under someone else's name.
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!me) return;
    const reset = () => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(signOut, IDLE_SIGN_OUT_MS);
    };
    reset();
    const events = ['pointerdown', 'keydown'] as const;
    events.forEach((e) => window.addEventListener(e, reset));
    return () => { window.clearTimeout(timer.current); events.forEach((e) => window.removeEventListener(e, reset)); };
  }, [me, signOut]);

  const [clocking, setClocking] = useState(false);
  const signIn = async (pin: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.signIn(pin);
      setSession(r.session);
      setMe(await api.me());
    } catch (e) {
      if (e instanceof ApiError && e.code === 'device_unknown') { forgetDevice(); setEnrolled(false); }
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  if (!enrolled) return <Enrol onDone={() => setEnrolled(true)} />;
  // Kitchen and bar screens show orders only; nobody signs in on them.
  if (savedDevice()?.kind === 'kitchen') return <Kitchen onUnknown={() => { forgetDevice(); setEnrolled(false); }} />;
  if (!me) {
    return (
      <div className="screen centre">
        <div className="brand">Innventure</div>
        <PinPad title="Enter your PIN" hint={savedDevice()?.name} error={error} busy={busy} onSubmit={signIn} />
        <button className="btn ghost clock-btn" onClick={() => setClocking(true)}>Clock in / out</button>
        {clocking && <Clock onClose={() => setClocking(false)} />}
      </div>
    );
  }
  return <Till me={me} onSignOut={signOut} />;
}

function Enrol({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.enrol(code);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="screen centre">
      <div className="brand">Innventure</div>
      <div className="panel enrol">
        <div className="pin-title">Set up this till</div>
        <div className="pin-hint">Enter the 8-character code from Home Office. It works once and expires after 15 minutes.</div>
        <input className="code" value={code} maxLength={8} autoFocus spellCheck={false} autoComplete="off"
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
          onKeyDown={(e) => { if (e.key === 'Enter' && code.length === 8) submit(); }} />
        <div className="pin-error" role="alert">{error ?? ''}</div>
        <button className="btn primary wide" disabled={busy || code.length !== 8} onClick={submit}>Set up till</button>
      </div>
    </div>
  );
}
