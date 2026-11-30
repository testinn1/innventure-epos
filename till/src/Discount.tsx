import { useEffect, useState } from 'react';
import { api, money, type DiscountRule, type Line, type Me, type Order } from './api';
import { PinPad } from './PinPad';

const RANK = { team: 1, supervisor: 2, manager: 3, admin: 4 } as const;
const WHO = { team: 'Anyone', supervisor: 'Supervisor', manager: 'Manager' } as const;

function valueLabel(r: DiscountRule) {
  if (r.kind === 'comp') return 'Item free';
  if (r.kind === 'percent') return r.open ? `Up to ${r.max_bp! / 100}%` : `${r.percent_bp! / 100}% off ${r.scope === 'line' ? 'item' : 'bill'}`;
  return `Up to ${money(r.max_pence!)} off`;
}

/**
 * Pick a discount the managers have set up, the item (for item discounts), the value (for open
 * ones) and a note if needed, then a PIN if the person on the till may not give it themselves.
 */
export function Discount({ me, order, onDone, onCancel }: {
  me: Me; order: Order; onDone: (o: Order) => void; onCancel: () => void;
}) {
  const [rules, setRules] = useState<DiscountRule[] | null>(null);
  const [rule, setRule] = useState<DiscountRule | null>(null);
  const [line, setLine] = useState<Line | null>(null);
  const [entry, setEntry] = useState('');
  const [note, setNote] = useState('');
  const [askPin, setAskPin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { api.discountRules().then((r) => setRules(r.rules), (e: Error) => setError(e.message)); }, []);

  const mine = (r: DiscountRule) => RANK[me.staff.role] >= RANK[r.min_role];
  const value = entry ? Number(entry) : 0;
  const lines = order.lines.filter((l) => l.status === 'active' && !(order.discounts ?? []).some((d) => d.line_id === l.id));

  const submit = async (pin?: string) => {
    if (!rule || busy) return;
    setBusy(true); setError(null);
    try {
      onDone(await api.addDiscount(order.id, {
        ruleId: rule.id, lineId: line?.id,
        percentBp: rule.kind === 'percent' && rule.open ? value * 100 : undefined,
        amountPence: rule.kind === 'amount' ? value : undefined,
        note: note.trim() || undefined, approverPin: pin,
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
      setAskPin(false);
    } finally { setBusy(false); }
  };

  if (askPin && rule) {
    return (
      <div className="overlay"><div className="dialog">
        <PinPad title={`${WHO[rule.min_role]} PIN`} hint={`${rule.name}${line ? ` on ${line.name}` : ''}`} error={error} busy={busy}
          onSubmit={(pin) => submit(pin)} onCancel={() => setAskPin(false)} />
      </div></div>
    );
  }

  const needLine = rule?.scope === 'line' && !line;
  const needValue = rule && rule.kind !== 'comp' && (rule.open || rule.kind === 'amount');
  const max = rule?.kind === 'percent' ? (rule.max_bp ?? 0) / 100 : rule?.max_pence ?? 0;
  const valueOk = !needValue || (value > 0 && value <= max);
  const noteOk = !rule?.needs_note || note.trim().length >= 2;

  return (
    <div className="overlay">
      <div className="dialog discount">
        <div className="pin-title">{rule ? rule.name : 'Discount'}</div>
        {error && <div className="pin-error" role="alert">{error}</div>}

        {!rule && (
          <div className="discount-rules">
            {rules === null && !error && <div className="muted">Loading…</div>}
            {rules?.map((r) => (
              <button key={r.id} className="discount-rule" onClick={() => setRule(r)}>
                <b>{r.name}</b>
                <span className="muted small">{valueLabel(r)}{r.scope === 'line' ? ' · one item' : ''}{mine(r) ? '' : ` · ${WHO[r.min_role].toLowerCase()} approves`}</span>
              </button>
            ))}
          </div>
        )}

        {rule && needLine && (
          <>
            <div className="pin-hint">Which item?</div>
            <div className="discount-rules">
              {lines.map((l) => (
                <button key={l.id} className="discount-rule" onClick={() => setLine(l)}>
                  <b>{l.qty} × {l.name}</b><span className="muted small">{money(l.line_total_pence)}</span>
                </button>
              ))}
              {lines.length === 0 && <div className="muted">No items left without a discount.</div>}
            </div>
          </>
        )}

        {rule && !needLine && (
          <div className="pay-cols">
            <div>
              {line && <div className="pin-hint">{line.qty} × {line.name} · {money(line.line_total_pence)}</div>}
              {needValue ? (
                <>
                  <div className="tendered">{rule.kind === 'percent' ? `${value}% off` : `${money(value)} off`}</div>
                  <div className="keys small-keys">
                    {['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map((k) => (
                      <button key={k} className="key" onClick={() => setEntry((e) => (k === '⌫' ? e.slice(0, -1) : (e + k).replace(/^0+/, '').slice(0, rule.kind === 'percent' ? 3 : 6)))}>{k}</button>
                    ))}
                  </div>
                  <div className="muted small">{rule.kind === 'percent' ? `Most ${max}%` : `Most ${money(max)}`}</div>
                </>
              ) : <div className="tendered">{valueLabel(rule)}</div>}
            </div>
            <div>
              <label className="side-head" htmlFor="dnote">Note{rule.needs_note ? ' (needed)' : ' (optional)'}</label>
              <input id="dnote" className="text-input" value={note} maxLength={120} placeholder={rule.needs_note ? 'e.g. whose meal, or what went wrong' : ''}
                onChange={(e) => setNote(e.target.value)} />
              <button className="btn primary wide big-btn" disabled={busy || !valueOk || !noteOk}
                onClick={() => (mine(rule) ? submit() : setAskPin(true))}>
                {mine(rule) ? 'Apply' : `Apply (${WHO[rule.min_role].toLowerCase()} PIN)`}
              </button>
            </div>
          </div>
        )}

        <button className="btn wide" onClick={() => (rule ? (line && rule.scope === 'line' ? setLine(null) : (setRule(null), setEntry(''), setNote(''))) : onCancel())}>Back</button>
      </div>
    </div>
  );
}

/** Taking a discount off again: the same people who can give it. */
export function RemoveDiscount({ me, order, discount, onDone, onCancel }: {
  me: Me; order: Order; discount: NonNullable<Order['discounts']>[number]; onDone: (o: Order) => void; onCancel: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [askPin, setAskPin] = useState(false);
  const go = async (pin?: string) => {
    setBusy(true); setError(null);
    try { onDone(await api.removeDiscount(order.id, discount.id, pin)); }
    catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'approval_needed') setAskPin(true);
      setError(err.message);
    } finally { setBusy(false); }
  };
  void me;
  if (askPin) {
    return <div className="overlay"><div className="dialog">
      <PinPad title="Approver PIN" hint={`Remove ${discount.name}`} error={error} busy={busy} onSubmit={go} onCancel={onCancel} />
    </div></div>;
  }
  return (
    <div className="overlay">
      <div className="dialog centre-text">
        <div className="pin-title">Remove {discount.name}?</div>
        {discount.note && <div className="pin-hint">{discount.note}</div>}
        {error && <div className="pin-error" role="alert">{error}</div>}
        <div className="row-btns">
          <button className="btn wide" onClick={onCancel}>Keep it</button>
          <button className="btn danger wide" disabled={busy} onClick={() => go()}>Remove</button>
        </div>
      </div>
    </div>
  );
}
