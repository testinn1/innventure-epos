import { useEffect, useState } from 'react';

export function PinPad({ title, hint, error, busy, onSubmit, onCancel, maxLength = 8 }: {
  title: string; hint?: string; error?: string | null; busy?: boolean;
  onSubmit: (pin: string) => void; onCancel?: () => void; maxLength?: number;
}) {
  const [pin, setPin] = useState('');
  useEffect(() => { if (error) setPin(''); }, [error]);

  const press = (k: string) => {
    if (busy) return;
    if (k === 'back') setPin((p) => p.slice(0, -1));
    else if (k === 'ok') { if (pin.length >= 4) onSubmit(pin); }
    else setPin((p) => (p.length < maxLength ? p + k : p));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('back');
      else if (e.key === 'Enter') press('ok');
      else if (e.key === 'Escape' && onCancel) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="pinpad">
      <div className="pin-title">{title}</div>
      {hint && <div className="pin-hint">{hint}</div>}
      <div className="pin-dots" aria-label={`${pin.length} digits entered`}>
        {Array.from({ length: Math.max(4, pin.length) }, (_, i) => <span key={i} className={i < pin.length ? 'dot on' : 'dot'} />)}
      </div>
      <div className="pin-error" role="alert">{error ?? ''}</div>
      <div className="keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'].map((k) => (
          <button key={k} className={`key ${k === 'ok' ? 'key-ok' : ''}`} disabled={busy || (k === 'ok' && pin.length < 4)}
            onClick={() => press(k)}>{k === 'back' ? '⌫' : k === 'ok' ? 'Enter' : k}</button>
        ))}
      </div>
      {onCancel && <button className="link" onClick={onCancel}>Cancel</button>}
    </div>
  );
}
