import { useState } from 'react';
import { adminCall, when } from './api';
import { type PageProps, useAction, useLoad } from './shared';

interface State {
  connected: boolean; error: string | null;
  users: { id: number; name: string; employeeId: string | null }[];
  teams: { id: number; name: string; locationId: number | null }[];
  staff: { id: number; display_name: string; workforce_user_id: number | null; sites: string }[];
  sites: { code: string; name: string; workforce_team_id: number | null }[];
  counts: { status: string; n: number }[];
  problems: { id: string; staff: string; site: string; kind: string; at: string; status: string; attempts: number; last_error: string }[];
  locations: { id: number; name: string }[];
  demand: { code: string; name: string; workforce_location_id: number | null; streams: number; days_sent: number; days_waiting: number; last_sent: string | null; last_error: string | null }[];
}
const KIND: Record<string, string> = { start: 'In', break_start: 'Break', break_finish: 'Back', finish: 'Out' };

/** Clocking on the tills goes to Workforce.com: link each person to their Workforce user. */
export function WorkforcePage({ onSignedOut }: PageProps) {
  const st = useLoad(() => adminCall<State>('GET', '/workforce'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const [note, setNote] = useState<string | null>(null);
  const d = st.data;
  const n = (s: string) => d?.counts.find((c) => c.status === s)?.n ?? 0;
  const unlinked = d?.staff.filter((s) => !s.workforce_user_id).length ?? 0;

  return (
    <section>
      <div className="bo-head"><h1>Workforce clocking</h1>
        <span className="bo-row-actions">
          <button className="bo-btn" disabled={act.busy || !d?.connected} onClick={() => act.run(async () => {
            const r = await adminCall<{ matched: number; left: number }>('POST', '/workforce/match');
            setNote(`Linked ${r.matched} by name. ${r.left} still to link by hand.`); st.reload();
          })}>Link by name</button>
          <button className="bo-btn primary" disabled={act.busy || !d?.connected} onClick={() => act.run(async () => { await adminCall('POST', '/workforce/retry'); st.reload(); })}>Send waiting now</button>
        </span>
      </div>
      <p className="bo-muted">Staff clock in and out on any till at their site with their PIN. Each clock goes to Workforce within a minute, as a clock-in for the person's Workforce user, and shows on their timesheet there.</p>
      {(st.error || act.error) && <div className="bo-error">{st.error ?? act.error}</div>}
      {note && <div className="bo-card ok">{note}</div>}
      {d && !d.connected && <div className="bo-card">Workforce is not connected yet. In Workforce, make an API access token with the <b>user</b>, <b>device</b> and <b>department</b> scopes, then add it to the epos-api service in Railway as <code>WORKFORCE_TOKEN</code>. Clocks made before then wait and are sent once it is connected.</div>}
      {d?.error && <div className="bo-error">Workforce: {d.error}</div>}

      {d && <div className="bo-tiles">
        <div className="bo-tile"><span>Sent</span><b>{n('sent')}</b></div>
        <div className="bo-tile"><span>Waiting</span><b>{n('pending')}</b></div>
        <div className={`bo-tile ${n('failed') ? 'bad' : ''}`}><span>Failed</span><b>{n('failed')}</b></div>
        <div className={`bo-tile ${unlinked ? 'bad' : ''}`}><span>Staff not linked</span><b>{unlinked}</b></div>
        <div className="bo-tile"><span>Workforce users</span><b>{d.users.length}</b></div>
      </div>}

      <h2>Staff</h2>
      <table className="bo-table">
        <thead><tr><th>Name on the tills</th><th>Sites</th><th>Workforce user</th></tr></thead>
        <tbody>{d?.staff.map((s) => (
          <tr key={s.id}><td>{s.display_name}</td><td>{s.sites}</td><td>
            <select value={s.workforce_user_id ?? ''} disabled={act.busy || !d.connected} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/workforce/staff/${s.id}`, { userId: e.target.value ? Number(e.target.value) : null }); st.reload();
            })}>
              <option value="">Not linked</option>
              {s.workforce_user_id && !d.users.some((u) => u.id === s.workforce_user_id) && <option value={s.workforce_user_id}>User {s.workforce_user_id} (not active in Workforce)</option>}
              {d.users.map((u) => {
                const other = d.staff.find((x) => x.workforce_user_id === u.id && x.id !== s.id);
                return <option key={u.id} value={u.id} disabled={!!other}>{u.name}{u.employeeId ? ` (${u.employeeId})` : ''}{other ? ` (linked to ${other.display_name})` : ''}</option>;
              })}
            </select>
          </td></tr>
        ))}</tbody>
      </table>

      <h2>Team for each site (optional)</h2>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Workforce team the clock-ins go to</th></tr></thead>
        <tbody>{d?.sites.map((s) => (
          <tr key={s.code}><td>{s.name}</td><td>
            <select value={s.workforce_team_id ?? ''} disabled={act.busy || !d.connected} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/workforce/sites/${s.code}`, { teamId: e.target.value ? Number(e.target.value) : null }); st.reload();
            })}>
              <option value="">Workforce decides (from the rota)</option>
              {d.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </td></tr>
        ))}</tbody>
      </table>

      <h2>Demand data for scheduling</h2>
      <p className="bo-muted">Every 5 minutes each linked site sends Workforce four 15-minute figures: <b>sales</b> (£ ex VAT, after discounts, when each item was rung in), <b>covers</b> (table bills, when opened), <b>plates</b> (each plate or side is 1: food items, plus options ticked as a Side) and <b>glasses</b> (each glass, bottle or pint is 1). Override a product under Products › Counts for scheduling. Training bills and voids are left out. They appear in Workforce as data streams named "EPOS &lt;site&gt;: …" on the site's location, ready for rostering ratios and forecasts. The token needs the <b>datastream</b> scope too.</p>
      <Backfill busy={act.busy} disabled={!d?.connected} onRun={(days) => act.run(async () => {
        const r = await adminCall<{ queued: number }>('POST', '/workforce/demand/backfill', { days });
        setNote(`${r.queued} past site-days queued. They go a fortnight at a time, every 5 minutes.`); st.reload();
      })} onSend={() => act.run(async () => { const r = await adminCall<{ sent: number }>('POST', '/workforce/demand/send'); setNote(`Sent ${r.sent} site-days.`); st.reload(); })} />
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Workforce location</th><th className="num">Days sent</th><th className="num">Waiting</th><th>Last sent</th><th>Problem</th></tr></thead>
        <tbody>{d?.demand.map((s) => (
          <tr key={s.code}><td>{s.name}</td><td>
            <select value={s.workforce_location_id ?? ''} disabled={act.busy || !d.connected} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/workforce/sites/${s.code}/location`, { locationId: e.target.value ? Number(e.target.value) : null }); st.reload();
            })}>
              <option value="">Not sent</option>
              {s.workforce_location_id && !d.locations.some((l) => l.id === s.workforce_location_id) && <option value={s.workforce_location_id}>Location {s.workforce_location_id}</option>}
              {d.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </td><td className="num">{s.days_sent}</td><td className="num">{s.days_waiting}</td><td>{when(s.last_sent)}</td><td className="bo-bad">{s.last_error ?? ''}</td></tr>
        ))}</tbody>
      </table>

      {d && d.problems.length > 0 && <>
        <h2>Waiting or failed</h2>
        <table className="bo-table">
          <thead><tr><th>Who</th><th>Site</th><th>Clock</th><th>When</th><th className="num">Tries</th><th>Why</th></tr></thead>
          <tbody>{d.problems.map((p) => (
            <tr key={p.id}><td>{p.staff}</td><td>{p.site}</td><td>{KIND[p.kind]}</td><td>{when(p.at)}</td><td className="num">{p.attempts}</td>
              <td className={p.status === 'failed' ? 'bo-bad' : ''}>{p.last_error}</td></tr>
          ))}</tbody>
        </table>
      </>}
    </section>
  );
}

function Backfill({ busy, disabled, onRun, onSend }: { busy: boolean; disabled: boolean; onRun: (days: number) => void; onSend: () => void }) {
  const [weeks, setWeeks] = useState('8');
  return (
    <div className="bo-row-actions">
      <label>Send history for the last <input type="number" min={1} max={26} value={weeks} onChange={(e) => setWeeks(e.target.value)} style={{ width: 60 }} /> weeks</label>
      <button className="bo-btn" disabled={busy || disabled || !(Number(weeks) >= 1 && Number(weeks) <= 26)} onClick={() => onRun(Number(weeks) * 7)}>Queue history</button>
      <button className="bo-btn primary" disabled={busy || disabled} onClick={onSend}>Send now</button>
    </div>
  );
}
