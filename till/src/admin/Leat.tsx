import { useState } from 'react';
import { adminCall, pounds, when } from './api';
import { type PageProps, useAction, useLoad } from './shared';

interface State {
  connected: boolean; error: string | null;
  shops: { uuid: string; name: string }[];
  rewards: { uuid: string; title: string; requiredCredits: number; active: boolean }[];
  promotions: { uuid: string; name: string }[];
  sites: { code: string; name: string; leat_shop_uuid: string | null }[];
  links: { kind: 'reward' | 'promotion'; leat_uuid: string; name: string; rule_id: number; rule_name: string }[];
  rules: { id: number; name: string; kind: string; scope: string }[];
  counts: { status: string; n: number }[];
  problems: { id: string; site: string; kind: string; status: string; attempts: number; last_error: string; created_at: string }[];
  unknown: { id: string; site: string; kind: string; amount_pence: number; card_label: string | null; created_at: string; staff: string }[];
}
const JOB: Record<string, string> = {
  credit: 'Points', credit_adjust: 'Points change', voucher_redeem: 'Use voucher', voucher_release: 'Give voucher back', reward_reverse: 'Give points back',
};

/** Leat: which shop each site is, and which Leat rewards and vouchers give which discount. */
export function LeatPage({ onSignedOut }: PageProps) {
  const st = useLoad(() => adminCall<State>('GET', '/leat'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const [checking, setChecking] = useState<State['unknown'][number] | null>(null);
  const [note, setNote] = useState('');
  const d = st.data;
  const n = (s: string) => d?.counts.find((c) => c.status === s)?.n ?? 0;
  const linkOf = (kind: string, uuid: string) => d?.links.find((l) => l.kind === kind && l.leat_uuid === uuid);
  const link = (kind: 'reward' | 'promotion', uuid: string, name: string, ruleId: string) => act.run(async () => {
    await adminCall('POST', '/leat/links', { kind, leatUuid: uuid, name, ruleId: ruleId ? Number(ruleId) : null }); st.reload();
  });
  const RuleSelect = ({ kind, uuid, name }: { kind: 'reward' | 'promotion'; uuid: string; name: string }) => (
    <select value={linkOf(kind, uuid)?.rule_id ?? ''} disabled={act.busy} onChange={(e) => link(kind, uuid, name, e.target.value)}>
      <option value="">Not on the tills</option>
      {d?.rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
    </select>
  );

  return (
    <section>
      <div className="bo-head"><h1>Leat</h1>
        <button className="bo-btn primary" disabled={act.busy || !d?.connected} onClick={() => act.run(async () => { await adminCall('POST', '/leat/retry'); st.reload(); })}>Retry failed</button>
      </div>
      <p className="bo-muted">Staff find the guest on the till by their Leat card, app QR code or email. Points are added once the bill is paid (on what they paid for the items, not service or tips) and taken back if the bill is refunded. A reward or voucher only gives the "Leat only" discount it is linked to here; staff cannot give those discounts themselves.</p>
      {(st.error || act.error) && <div className="bo-error">{st.error ?? act.error}</div>}
      {d && !d.connected && <div className="bo-card">Leat is not connected yet. In the Leat Business Dashboard go to <b>Apps › Integrations › Personal Access Tokens</b>, make a token, and add it to the epos-api service in Railway as <code>LEAT_API_KEY</code>. Don't send it in chat or email.</div>}
      {d?.error && <div className="bo-error">Leat: {d.error}</div>}

      {d && <div className="bo-tiles">
        <div className="bo-tile"><span>Sent</span><b>{n('sent')}</b></div>
        <div className="bo-tile"><span>Waiting</span><b>{n('pending')}</b></div>
        <div className={`bo-tile ${n('failed') ? 'bad' : ''}`}><span>Failed</span><b>{n('failed')}</b></div>
        <div className={`bo-tile ${d.unknown.length ? 'bad' : ''}`}><span>Payments to check</span><b>{d.unknown.length}</b></div>
      </div>}

      {d && d.unknown.length > 0 && <>
        <h2>Gift card and prepaid payments to check</h2>
        <p className="bo-muted">Leat didn't answer when these were taken, so the till didn't count them. Look each one up in Leat. If the money was taken, put it back in Leat first. Then mark it checked so the bill can be paid another way.</p>
        <table className="bo-table">
          <thead><tr><th>When</th><th>Site</th><th>Type</th><th>Card</th><th>Staff</th><th className="num">Amount</th><th /></tr></thead>
          <tbody>{d.unknown.map((u) => (
            <tr key={u.id}><td>{when(u.created_at)}</td><td>{u.site}</td><td>{u.kind === 'giftcard' ? 'Gift card' : 'Prepaid'}</td><td>{u.card_label ?? ''}</td>
              <td>{u.staff}</td><td className="num">{pounds(u.amount_pence)}</td>
              <td className="bo-row-actions"><button className="bo-btn small" onClick={() => { setChecking(u); setNote(''); }}>Checked in Leat</button></td></tr>
          ))}</tbody>
        </table>
        {checking && <div className="bo-card">
          <label>What did Leat show for {pounds(checking.amount_pence)} at {checking.site}?
            <input value={note} maxLength={200} placeholder="e.g. Not taken in Leat" onChange={(e) => setNote(e.target.value)} autoFocus /></label>
          <div className="bo-actions">
            <button className="bo-btn" onClick={() => setChecking(null)}>Cancel</button>
            <button className="bo-btn primary" disabled={act.busy || note.trim().length < 3} onClick={() => act.run(async () => {
              await adminCall('POST', `/leat/payments/${checking.id}/resolve`, { note }); setChecking(null); st.reload();
            })}>Mark checked, not taken</button>
          </div>
        </div>}
      </>}

      <h2>Leat shop for each site</h2>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Leat shop</th></tr></thead>
        <tbody>{d?.sites.map((s) => (
          <tr key={s.code}><td>{s.name}</td><td>
            <select value={s.leat_shop_uuid ?? ''} disabled={act.busy || !d.connected} onChange={(e) => act.run(async () => {
              await adminCall('POST', `/leat/sites/${s.code}`, { shopUuid: e.target.value || null }); st.reload();
            })}>
              <option value="">Not linked (Leat is off on this site's tills)</option>
              {s.leat_shop_uuid && !d.shops.some((x) => x.uuid === s.leat_shop_uuid) && <option value={s.leat_shop_uuid}>Shop {s.leat_shop_uuid.slice(0, 8)}</option>}
              {d.shops.map((x) => <option key={x.uuid} value={x.uuid}>{x.name}</option>)}
            </select>
          </td></tr>
        ))}</tbody>
      </table>

      {d && d.rules.length === 0 && <div className="bo-card">Add a discount marked <b>Leat only</b> on the Discounts page, then link Leat rewards and vouchers to it here.</div>}
      <h2>Rewards</h2>
      <table className="bo-table">
        <thead><tr><th>Leat reward</th><th className="num">Points</th><th>Discount it gives</th></tr></thead>
        <tbody>{d?.rewards.map((r) => (
          <tr key={r.uuid} className={r.active ? '' : 'off'}><td>{r.title}</td><td className="num">{r.requiredCredits}</td>
            <td><RuleSelect kind="reward" uuid={r.uuid} name={r.title} /></td></tr>
        ))}</tbody>
      </table>
      <h2>Voucher promotions</h2>
      <table className="bo-table">
        <thead><tr><th>Leat promotion</th><th>Discount its vouchers give</th></tr></thead>
        <tbody>{d?.promotions.map((p) => (
          <tr key={p.uuid}><td>{p.name}</td><td><RuleSelect kind="promotion" uuid={p.uuid} name={p.name} /></td></tr>
        ))}</tbody>
      </table>

      {d && d.problems.length > 0 && <>
        <h2>Waiting or failed</h2>
        <table className="bo-table">
          <thead><tr><th>When</th><th>Site</th><th>What</th><th className="num">Tries</th><th>Why</th></tr></thead>
          <tbody>{d.problems.map((p) => (
            <tr key={p.id}><td>{when(p.created_at)}</td><td>{p.site}</td><td>{JOB[p.kind] ?? p.kind}</td><td className="num">{p.attempts}</td>
              <td className={p.status === 'failed' ? 'bo-bad' : ''}>{p.last_error}</td></tr>
          ))}</tbody>
        </table>
      </>}
    </section>
  );
}
