import { useState } from 'react';
import { adminCall } from './api';
import { Modal, type PageProps, useAction, useLoad } from './shared';

interface Rule {
  id: number; code: string; name: string; kind: 'percent' | 'amount' | 'comp'; scope: 'line' | 'bill';
  percent_bp: number | null; open: boolean; max_bp: number | null; max_pence: number | null;
  min_role: 'team' | 'supervisor' | 'manager'; needs_note: boolean; active: boolean; leat_only?: boolean;
}
const WHO = { team: 'Anyone', supervisor: 'Supervisor or manager', manager: 'Manager only' } as const;
const gbp = (p: number) => `£${(p / 100).toFixed(2)}`;

function what(r: Rule) {
  if (r.kind === 'comp') return r.max_pence ? `One item free, up to ${gbp(r.max_pence)}` : 'One item free';
  if (r.kind === 'amount') return `Money off the bill, up to ${gbp(r.max_pence ?? 0)}`;
  const on = r.scope === 'line' ? 'one item' : 'the bill';
  return r.open ? `Staff choose up to ${(r.max_bp ?? 0) / 100}% off ${on}` : `${(r.percent_bp ?? 0) / 100}% off ${on}`;
}

/** Discounts the tills can give. Changes are journaled; tills cannot make up their own. */
export function Discounts({ onSignedOut }: PageProps) {
  const list = useLoad(() => adminCall<{ rules: Rule[] }>('GET', '/discounts'), [], onSignedOut);
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);
  return (
    <section>
      <div className="bo-head"><h1>Discounts</h1><button className="bo-btn primary" onClick={() => setEditing('new')}>Add discount</button></div>
      <p className="bo-muted">These are the only discounts the tills can give, at every site. The database works out the money and checks who is giving it; every discount given or removed is in the journal, and totals show on X and Z reads.</p>
      {list.error && <div className="bo-error">{list.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Name</th><th>What it does</th><th>Who can give it</th><th>Note needed</th><th /></tr></thead>
        <tbody>{list.data?.rules.map((r) => (
          <tr key={r.id} className={r.active ? '' : 'off'}>
            <td>{r.name}</td><td>{what(r)}</td><td>{r.leat_only ? 'Leat reward or voucher only' : WHO[r.min_role]}</td><td>{r.needs_note ? 'Yes' : 'No'}</td>
            <td className="bo-row-actions"><button className="bo-btn small" onClick={() => setEditing(r)}>Edit</button></td>
          </tr>
        ))}</tbody>
      </table>
      {editing && <EditRule rule={editing === 'new' ? null : editing} onSignedOut={onSignedOut}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); list.reload(); }} />}
    </section>
  );
}

function EditRule({ rule, onSaved, onClose, onSignedOut }: { rule: Rule | null; onSaved: () => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [v, setV] = useState({
    name: rule?.name ?? '', kind: rule?.kind ?? 'percent', scope: rule?.scope ?? 'bill', open: rule?.open ?? false,
    percent: String((rule?.percent_bp ?? 1000) / 100), maxPercent: String((rule?.max_bp ?? 2500) / 100),
    maxPounds: ((rule?.max_pence ?? 2000) / 100).toFixed(2), minRole: rule?.min_role ?? 'supervisor',
    needsNote: rule?.needs_note ?? true, active: rule?.active ?? true, leatOnly: rule?.leat_only ?? false,
  });
  const bp = (x: string) => Math.round(Number(x) * 100);
  return (
    <Modal title={rule ? `Edit ${rule.name}` : 'Add discount'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const body = {
          name: v.name, open: v.kind === 'amount' || (v.open && !v.leatOnly),
          percentBp: v.kind === 'percent' && (!v.open || v.leatOnly) ? bp(v.percent) : null,
          maxBp: v.kind === 'percent' && v.open && !v.leatOnly ? bp(v.maxPercent) : null,
          maxPence: v.kind === 'amount' || (v.kind === 'comp' && v.leatOnly) ? bp(v.maxPounds) : null,
          minRole: v.minRole, needsNote: v.needsNote, active: v.active, leatOnly: v.leatOnly,
        };
        if (rule) await adminCall('POST', `/discounts/${rule.id}`, body);
        else await adminCall('POST', '/discounts', { ...body, kind: v.kind, scope: v.kind === 'comp' ? 'line' : v.scope });
        onSaved();
      }); }}>
        {act.error && <div className="bo-error">{act.error}</div>}
        <label>Name on the till<input value={v.name} maxLength={40} onChange={(e) => setV({ ...v, name: e.target.value })} required autoFocus /></label>
        {!rule && <>
          <label>Type<select value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value as Rule['kind'] })}>
            <option value="percent">Percent off</option><option value="amount">Money off the bill</option><option value="comp">Item free (comp)</option>
          </select></label>
          {v.kind === 'percent' && <label>Applies to<select value={v.scope} onChange={(e) => setV({ ...v, scope: e.target.value as Rule['scope'] })}>
            <option value="bill">The whole bill</option><option value="line">One item</option>
          </select></label>}
        </>}
        {v.kind === 'percent' && <>
          {!v.leatOnly && <label className="bo-check"><input type="checkbox" checked={v.open} onChange={(e) => setV({ ...v, open: e.target.checked })} /> Staff choose the percent</label>}
          {v.open && !v.leatOnly
            ? <label>Most staff can give (%)<input type="number" min={1} max={100} step={0.5} value={v.maxPercent} onChange={(e) => setV({ ...v, maxPercent: e.target.value })} required /></label>
            : <label>Percent off<input type="number" min={1} max={100} step={0.5} value={v.percent} onChange={(e) => setV({ ...v, percent: e.target.value })} required /></label>}
        </>}
        {v.kind === 'comp' && v.leatOnly && <label>Free item worth up to (£)<input type="number" min={0.01} max={1000} step={0.01} value={v.maxPounds} onChange={(e) => setV({ ...v, maxPounds: e.target.value })} required /></label>}
        {v.kind === 'amount' && <label>{v.leatOnly ? 'Amount off (£)' : 'Most staff can take off (£)'}<input type="number" min={0.01} max={1000} step={0.01} value={v.maxPounds} onChange={(e) => setV({ ...v, maxPounds: e.target.value })} required /></label>}
        <label className="bo-check"><input type="checkbox" checked={v.leatOnly} onChange={(e) => setV({ ...v, leatOnly: e.target.checked, open: e.target.checked ? false : v.open })} /> Leat only: given by a Leat reward or voucher, never by staff (link it on the Leat page)</label>
        {!v.leatOnly && <><label>Who can give it<select value={v.minRole} onChange={(e) => setV({ ...v, minRole: e.target.value as Rule['min_role'] })}>
          <option value="team">Anyone</option><option value="supervisor">Supervisor or manager (others need their PIN)</option><option value="manager">Manager only (others need a manager's PIN)</option>
        </select></label>
        <label className="bo-check"><input type="checkbox" checked={v.needsNote} onChange={(e) => setV({ ...v, needsNote: e.target.checked })} /> Needs a note (e.g. whose meal, what went wrong)</label></>}
        <label className="bo-check"><input type="checkbox" checked={v.active} onChange={(e) => setV({ ...v, active: e.target.checked })} /> Available on the tills</label>
        <div className="bo-actions"><button type="button" className="bo-btn" onClick={onClose}>Cancel</button><button className="bo-btn primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}
