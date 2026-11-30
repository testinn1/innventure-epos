import { useCallback, useEffect, useState } from 'react';
import { AdminError, type Me, type Site } from './api';

export interface PageProps { me: Me; sites: Site[]; onSignedOut: () => void }

/** Loads data, re-loads on demand, and sends the person to sign-in if the session ended. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[], onSignedOut: () => void) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try { setData(await load()); setError(null); }
    catch (e) {
      if (e instanceof AdminError && e.status === 401) onSignedOut();
      else setError(e instanceof Error ? e.message : 'Something went wrong');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { data, error, reload };
}

export function useAction(onSignedOut: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); }
    catch (e) {
      if (e instanceof AdminError && e.status === 401) onSignedOut();
      else setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally { setBusy(false); }
  };
  return { error, busy, run, setError };
}

export function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="bo-overlay" onMouseDown={onClose}>
      <div className="bo-card bo-modal" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={title}>
        <div className="bo-modal-head"><h2>{title}</h2><button className="bo-link" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

export function SiteSelect({ sites, value, onChange, all = 'All sites' }: { sites: Site[]; value: string; onChange: (v: string) => void; all?: string | null }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {all !== null && <option value="">{all}</option>}
      {sites.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
    </select>
  );
}

/** A secret shown once (PIN, set-up code, temporary password) with a clear warning. */
export function ShowOnce({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="bo-once">
      <div className="bo-muted">{label}</div>
      <div className="bo-once-value">{value}</div>
      <p>{note}</p>
    </div>
  );
}
