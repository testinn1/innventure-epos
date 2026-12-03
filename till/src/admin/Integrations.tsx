import { adminCall, when } from './api';
import { type PageProps, useAction, useLoad } from './shared';

interface State {
  connected: boolean; error: string | null;
  outlets: { id: number; name: string; reference: string | null }[];
  sites: { code: string; name: string; indicater_outlet_id: number | null }[];
  counts: { status: string; n: number }[];
  problems: { order_id: string; site: string; status: string; attempts: number; last_error: string; created_at: string }[];
  allergens: { value: { last?: string; dishes?: number }; updated_at: string } | null;
  allergenCount: number;
}

/** Links to other systems. IndiCater: sales out, allergens in. */
export function Integrations({ onSignedOut }: PageProps) {
  const st = useLoad(() => adminCall<State>('GET', '/indicater'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const d = st.data;
  const n = (s: string) => d?.counts.find((c) => c.status === s)?.n ?? 0;

  return (
    <section>
      <div className="bo-head"><h1>IndiCater</h1>
        <span className="bo-row-actions">
          <button className="bo-btn" disabled={act.busy || !d?.connected} onClick={() => act.run(async () => { await adminCall('POST', '/indicater/allergens'); st.reload(); })}>Refresh allergens now</button>
          <button className="bo-btn primary" disabled={act.busy || !d?.connected} onClick={() => act.run(async () => { await adminCall('POST', '/indicater/retry'); st.reload(); })}>Send waiting sales now</button>
        </span>
      </div>
      <p className="bo-muted">Every closed bill is sent to IndiCater as sales (cash or card), one line per item with its PLU, within a minute. If a bill is reopened or refunded afterwards, its sale in IndiCater is corrected to match. Allergens come back hourly from each dish's Dish Reference (the PLU) and show on the tills.</p>
      {(st.error || act.error) && <div className="bo-error">{st.error ?? act.error}</div>}
      {d && !d.connected && <div className="bo-card">IndiCater is not connected yet. Add <code>INDICATER_USERNAME</code>, <code>INDICATER_PASSWORD</code> and <code>INDICATER_COMPANY_ID</code> to the epos-api service in Railway (an IndiCater user just for the tills is best).</div>}
      {d?.error && <div className="bo-error">IndiCater: {d.error}</div>}

      {d && <div className="bo-tiles">
        <div className="bo-tile"><span>Sent</span><b>{n('sent')}</b></div>
        <div className="bo-tile"><span>Waiting</span><b>{n('pending')}</b></div>
        <div className={`bo-tile ${n('failed') ? 'bad' : ''}`}><span>Failed</span><b>{n('failed')}</b></div>
        <div className="bo-tile"><span>Dishes with allergens</span><b>{d.allergenCount}</b></div>
        <div className="bo-tile"><span>Allergens refreshed</span><b>{d.allergens ? when(d.allergens.updated_at) : 'Never'}</b></div>
      </div>}

      <h2>Which IndiCater outlet each site is</h2>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>IndiCater outlet</th></tr></thead>
        <tbody>{d?.sites.map((s) => (
          <tr key={s.code}><td>{s.name}</td><td>
            <select value={s.indicater_outlet_id ?? ''} disabled={act.busy || !d.connected} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/indicater/sites/${s.code}`, { outletId: e.target.value ? Number(e.target.value) : null });
              st.reload();
            })}>
              <option value="">Not linked (sales wait)</option>
              {s.indicater_outlet_id && !d.outlets.some((o) => o.id === s.indicater_outlet_id) && <option value={s.indicater_outlet_id}>Outlet {s.indicater_outlet_id}</option>}
              {d.outlets.map((o) => <option key={o.id} value={o.id}>{o.name}{o.reference ? ` (${o.reference})` : ''}</option>)}
            </select>
          </td></tr>
        ))}</tbody>
      </table>

      {d && d.problems.length > 0 && <>
        <h2>Problems</h2>
        <table className="bo-table">
          <thead><tr><th>Bill</th><th>Site</th><th>Closed</th><th className="num">Tries</th><th>Last error</th></tr></thead>
          <tbody>{d.problems.map((p) => (
            <tr key={p.order_id}><td><code>{p.order_id.slice(0, 8)}</code></td><td>{p.site}</td><td>{when(p.created_at)}</td>
              <td className="num">{p.attempts}</td><td className={p.status === 'failed' ? 'bo-bad' : ''}>{p.last_error}</td></tr>
          ))}</tbody>
        </table>
      </>}
    </section>
  );
}
