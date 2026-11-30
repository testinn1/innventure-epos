import { useEffect, useState } from 'react';
import { api, money, type Plan, type PlanTable } from './api';

function minutes(iso: string | null) {
  if (!iso) return '';
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

/**
 * The site's tables. Free tables open a new bill (asking how many guests); tables with a bill
 * open it. In move mode only free tables can be picked.
 */
export function TablePlan({ mode, current, onOpenBill, onNewBill, onMove, onClose }: {
  mode: 'open' | 'move'; current?: string | null;
  onOpenBill: (orderId: string) => void;
  onNewBill: (label: string, covers?: number) => void;
  onMove: (label: string) => void;
  onClose: () => void;
}) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [area, setArea] = useState<number | null>(null);
  const [seat, setSeat] = useState<PlanTable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);

  useEffect(() => {
    let stop = false;
    const load = () => api.tables().then((p) => { if (!stop) { setPlan(p); setError(null); } }, (e: Error) => !stop && setError(e.message));
    load();
    const t = setInterval(() => { load(); tick((x) => x + 1); }, 15000);
    return () => { stop = true; clearInterval(t); };
  }, []);

  const areaId = area ?? plan?.areas[0]?.id ?? null;
  const tables = plan?.tables.filter((t) => t.area_id === areaId) ?? [];
  const tap = (t: PlanTable) => {
    if (mode === 'move') { if (!t.order_id) onMove(t.label); return; }
    if (t.order_id) onOpenBill(t.order_id); else setSeat(t);
  };

  if (seat) {
    return (
      <div className="overlay">
        <div className="dialog centre-text covers">
          <div className="pin-title">Table {seat.label}</div>
          <div className="pin-hint">How many guests? ({seat.seats} seats)</div>
          <div className="covers-grid">
            {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
              <button key={n} className={`key ${n === seat.seats ? 'suggest' : ''}`} onClick={() => onNewBill(seat.label, n)}>{n}</button>
            ))}
          </div>
          <div className="row-btns">
            <button className="btn wide" onClick={() => setSeat(null)}>Back</button>
            <button className="btn wide" onClick={() => onNewBill(seat.label)}>Skip</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="plan-screen">
      <header className="plan-head">
        <div className="pin-title">{mode === 'move' ? `Move ${current ? `table ${current}` : 'bill'} to…` : 'Tables'}</div>
        <nav className="tabs">
          {plan?.areas.map((a) => <button key={a.id} className={`tab ${a.id === areaId ? 'on' : ''}`} onClick={() => setArea(a.id)}>{a.name}</button>)}
        </nav>
        <div className="spacer" />
        <div className="plan-key"><span className="dot free" />Free <span className="dot busy" />Bill open <span className="dot unsent" />Not sent</div>
        <button className="btn" onClick={onClose}>Close</button>
      </header>
      {error && <div className="pin-error" role="alert">{error}</div>}
      <div className="plan-body">
        <div className="plan-canvas">
          {tables.map((t) => {
            const busy = !!t.order_id;
            const mine = current && t.label.toLowerCase() === current.toLowerCase();
            const blocked = mode === 'move' && busy;
            return (
              <button key={t.id} disabled={blocked}
                className={`ptable ${t.shape} ${busy ? 'busy' : 'free'} ${t.unsent ? 'unsent' : ''} ${mine ? 'mine' : ''}`}
                style={{ left: `${t.x}%`, top: `${t.y}%`, width: `${t.w}%`, height: `${t.h}%` }}
                onClick={() => tap(t)} aria-label={`Table ${t.label}${busy ? `, ${money(t.left_pence ?? 0)} to pay` : ', free'}`}>
                <span className="plabel">{t.label}</span>
                {busy ? <>
                  <span className="pmoney">{money(t.left_pence ?? 0)}</span>
                  <span className="pmeta">{t.covers ? `${t.covers} · ` : ''}{minutes(t.opened_at)}{t.unsent ? ` · ${t.unsent} not sent` : t.held ? ' · held' : ''}</span>
                </> : <span className="pmeta">{t.seats} seats</span>}
              </button>
            );
          })}
          {plan && tables.length === 0 && <div className="muted plan-empty">No tables in this area yet. A manager can draw the plan in the back office.</div>}
        </div>
        {mode === 'open' && (plan?.loose.length ?? 0) > 0 && (
          <aside className="plan-loose">
            <div className="side-head">Other bills</div>
            {plan!.loose.map((l) => (
              <button key={l.order_id} className="order-chip" onClick={() => onOpenBill(l.order_id)}>
                <span>{l.label}</span><span className="muted">{money(l.left_pence)}</span>
              </button>
            ))}
          </aside>
        )}
      </div>
    </div>
  );
}
