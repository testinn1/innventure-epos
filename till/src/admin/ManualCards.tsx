import { useState } from 'react';
import { adminCall, pounds, when } from './api';
import { Modal, type PageProps, SiteSelect, useAction, useLoad } from './shared';

interface Row {
  payment_id: string; at: string; site: string; bill: string; pence: number; reference: string; last4: string;
  manager: string | null; staff: string; status: 'matched' | 'checked' | 'waiting' | 'missing';
  dojo_at: string | null; dojo_ref: string | null; note: string | null; checked_by: string | null;
}
interface Unaccounted { id: number; at: string; pence: number; last4: string | null; reference: string | null; terminal: string | null }
interface Data { payments: Row[]; unaccounted: Unaccounted[]; dojo: { rows: number; first: string | null; last: string | null; uploaded: string | null } }
interface Upload { read: number; added: number; skipped: number; matched: number }

const STATUS: Record<Row['status'], string> = {
  matched: 'Matched to Dojo', checked: 'Checked by hand', waiting: 'Waiting for Dojo list', missing: 'NOT FOUND IN DOJO',
};

/**
 * Cards taken on the card machine by itself (internet down, or the till could not reach Dojo),
 * matched against the transactions list exported from the Dojo portal.
 */
export function ManualCardsPage({ sites, onSignedOut }: PageProps) {
  const today = new Date().toISOString().slice(0, 10);
  const [site, setSite] = useState('');
  const [from, setFrom] = useState(new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const list = useLoad(() => adminCall<Data>('GET', `/manual-cards?from=${from}&to=${to}${site ? `&site=${site}` : ''}`), [site, from, to], onSignedOut);
  const act = useAction(onSignedOut);
  const [result, setResult] = useState<Upload | null>(null);
  const [checking, setChecking] = useState<Row | null>(null);
  const [note, setNote] = useState('');
  const rows = list.data?.payments ?? [];
  const missing = rows.filter((r) => r.status === 'missing');
  const waiting = rows.filter((r) => r.status === 'waiting');

  const upload = (file: File | undefined) => file && act.run(async () => {
    const csv = await file.text();
    setResult(await adminCall<Upload>('POST', '/dojo/upload', { csv }));
    await list.reload();
  });
  const markChecked = () => checking && act.run(async () => {
    await adminCall('POST', `/manual-cards/${checking.payment_id}/checked`, { note });
    setChecking(null); setNote('');
    await list.reload();
  });

  return (
    <section>
      <div className="bo-head"><h1>Cards taken offline</h1>
        <span className="bo-row-actions"><SiteSelect sites={sites} value={site} onChange={setSite} />
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} /></span>
      </div>
      <p className="bo-muted">When the till cannot reach Dojo (internet down), staff take the card on the card machine by itself and a manager records it on the bill with the receipt reference and last 4 digits. Every day, export the transactions list from the Dojo portal (CSV) and upload it here: each payment is matched by amount, card digits and time. Anything Dojo has no record of is flagged in red; so is any Dojo sale that is on no bill.</p>
      {list.error && <div className="bo-error">{list.error}</div>}
      {act.error && <div className="bo-error">{act.error}</div>}
      <div className="bo-tiles">
        <div className="bo-tile"><span>Recorded offline</span><b>{rows.length} · {pounds(rows.reduce((n, r) => n + r.pence, 0))}</b></div>
        <div className={`bo-tile ${missing.length ? 'bad' : ''}`}><span>Not found in Dojo (over 2 days)</span><b>{missing.length}</b></div>
        <div className="bo-tile"><span>Waiting for Dojo list</span><b>{waiting.length}</b></div>
        <div className={`bo-tile ${list.data?.unaccounted.length ? 'bad' : ''}`}><span>Dojo sales on no bill</span><b>{list.data?.unaccounted.length ?? 0}</b></div>
        <div className="bo-tile"><span>Dojo list up to</span><b style={{ fontSize: 14 }}>{list.data?.dojo.last ? when(list.data.dojo.last) : 'Nothing uploaded'}</b></div>
      </div>
      <div className="bo-card">
        <label className="bo-file">Upload Dojo transactions (CSV)
          <input type="file" accept=".csv,text/csv" disabled={act.busy} onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} /></label>
        {result && <p className="bo-muted">Read {result.read} transactions ({result.added} new, {result.skipped} not sales or refunds). Matched {result.matched} payment{result.matched === 1 ? '' : 's'}.</p>}
      </div>

      <h2>Recorded on the tills</h2>
      <table className="bo-table">
        <thead><tr><th>When</th><th>Bill</th><th className="num">Amount</th><th>Receipt ref</th><th>Card</th><th>Manager</th><th>Dojo</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.payment_id}>
            <td>{when(r.at)}</td><td>{r.bill}</td><td className="num">{pounds(r.pence)}</td><td>{r.reference}</td><td>•••• {r.last4}</td>
            <td>{r.manager ?? ''}{r.staff && r.staff !== r.manager ? ` (rung by ${r.staff})` : ''}</td>
            <td className={r.status === 'missing' ? 'bo-bad' : ''}>
              {STATUS[r.status]}
              {r.dojo_at && <div className="bo-muted small">{when(r.dojo_at)}{r.dojo_ref ? ` · ${r.dojo_ref}` : ''}</div>}
              {r.note && <div className="bo-muted small">{r.checked_by}: {r.note}</div>}
            </td>
            <td>{(r.status === 'missing' || r.status === 'waiting') && <button className="bo-link" onClick={() => { setChecking(r); setNote(''); }}>Checked by hand</button>}</td>
          </tr>
        ))}</tbody>
      </table>
      {rows.length === 0 && !list.error && <p className="bo-muted">No cards taken offline in this period.</p>}

      <h2>Dojo sales on no bill</h2>
      <p className="bo-muted">Card machine sales in Dojo's list with no matching payment on any bill (offline or through the till). Find out which bill each belongs to.</p>
      <table className="bo-table">
        <thead><tr><th>When</th><th className="num">Amount</th><th>Card</th><th>Reference</th><th>Card machine</th></tr></thead>
        <tbody>{list.data?.unaccounted.map((u) => (
          <tr key={u.id}><td>{when(u.at)}</td><td className="num">{pounds(u.pence)}</td><td>{u.last4 ? `•••• ${u.last4}` : ''}</td><td>{u.reference ?? ''}</td><td>{u.terminal ?? ''}</td></tr>
        ))}</tbody>
      </table>
      {list.data?.unaccounted.length === 0 && <p className="bo-muted">None.</p>}

      {checking && <Modal title="Checked by hand" onClose={() => setChecking(null)}>
        <p>{checking.bill} · {pounds(checking.pence)} · ref {checking.reference} · card •••• {checking.last4}</p>
        <p className="bo-muted">Only if you have found this payment in the Dojo portal yourself. Say where (for example the Dojo transaction ID). This is recorded with your name.</p>
        <label>How it was checked<input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="bo-row-actions"><button className="bo-btn" disabled={act.busy || note.trim().length < 5} onClick={markChecked}>Mark as checked</button></div>
      </Modal>}
    </section>
  );
}
