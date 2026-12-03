import { useState } from 'react';
import { adminCall, pounds, when, type Site } from './api';
import { tenderName } from '../api';
import { LogoEditor } from './Logo';
import { Modal, type PageProps, SiteSelect, useAction, useLoad } from './shared';

export function Sites({ sites, onSignedOut, onSaved }: PageProps & { onSaved: () => void }) {
  const [edit, setEdit] = useState<Site | null>(null);
  return (
    <section>
      <div className="bo-head"><h1>Sites &amp; receipts</h1></div>
      <p className="bo-muted">What prints on each site's receipts, and its table service charge. A VAT receipt needs the business name, address and VAT number.</p>
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Logo</th><th>Business name</th><th>Address</th><th>VAT number</th><th className="num">Service charge</th><th className="num">Float</th><th /></tr></thead>
        <tbody>{sites.map((s) => (
          <tr key={s.code}>
            <td>{s.name}</td><td>{s.logo ? 'Yes' : <span className="bo-muted">None</span>}</td><td>{s.legal_name ?? <span className="bo-bad">Not set</span>}</td>
            <td>{s.address ?? <span className="bo-bad">Not set</span>}</td>
            <td className="mono">{s.vat_number ?? <span className="bo-bad">Not set</span>}</td>
            <td className="num">{s.service_charge_bp / 100}%</td>
            <td className="num">£{((s.float_pence ?? 0) / 100).toFixed(2)}</td>
            <td><button className="bo-btn small" onClick={() => setEdit(s)}>Edit</button></td>
          </tr>
        ))}</tbody>
      </table>
      {edit && <EditSite site={sites.find((s) => s.code === edit.code) ?? edit} sites={sites} onSignedOut={onSignedOut} onClose={() => setEdit(null)}
        onSaved={() => { setEdit(null); onSaved(); }} onLogo={onSaved} />}
    </section>
  );
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function EditSite({ site, sites, onClose, onSaved, onLogo, onSignedOut }: { site: Site; sites: Site[]; onClose: () => void; onSaved: () => void; onLogo: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [v, setV] = useState({
    legalName: site.legal_name ?? '', address: site.address ?? '', phone: site.phone ?? '',
    vatNumber: site.vat_number ?? '', receiptFooter: site.receipt_footer ?? '', service: String(site.service_charge_bp / 100),
    float: ((site.float_pence ?? 0) / 100).toFixed(2),
  });
  const [c25, setC25] = useState(site.challenge25 ?? true);
  const [svcPin, setSvcPin] = useState(site.service_removal_pin ?? true);
  const [hours, setHours] = useState(() => DAYS.map((_, dow) => {
    const h = site.licence_hours?.find((x) => x.dow === dow);
    return { on: !!h, opens: h?.opens ?? '10:00', closes: h?.closes ?? '23:00' };
  }));
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const copyFrom = sites.find((s) => s.code !== site.code && s.legal_name && s.vat_number);
  return (
    <Modal title={site.name} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const service = Number(v.service);
        if (!Number.isFinite(service) || service < 0 || service > 25) throw new Error('Service charge must be between 0 and 25%');
        const float = Math.round(Number(v.float) * 100);
        if (!Number.isFinite(float) || float < 0 || float > 1_000_000) throw new Error('Float must be between £0 and £10,000');
        await adminCall('POST', `/sites/${site.code}`, { legalName: v.legalName, address: v.address, phone: v.phone, vatNumber: v.vatNumber, receiptFooter: v.receiptFooter, serviceChargePercent: service, floatPence: float, challenge25: c25, serviceRemovalPin: svcPin });
        await adminCall('POST', `/sites/${site.code}/licence`, { hours: hours.map((h, dow) => ({ dow, opens: h.opens, closes: h.closes, on: h.on })).filter((h) => h.on).map(({ on: _on, ...h }) => h) });
        onSaved();
      }); }}>
        {copyFrom && !v.legalName && <p><button type="button" className="bo-link" onClick={() => setV({ ...v, legalName: copyFrom.legal_name ?? '', vatNumber: copyFrom.vat_number ?? '' })}>Use the business name and VAT number from {copyFrom.name}</button></p>}
        <label>Business name on receipts<input value={v.legalName} maxLength={80} placeholder="Innventure Ltd" onChange={set('legalName')} /></label>
        <label>Address (one line)<input value={v.address} maxLength={200} onChange={set('address')} /></label>
        <label>Phone<input value={v.phone} maxLength={30} onChange={set('phone')} /></label>
        <label>VAT number<input value={v.vatNumber} maxLength={16} placeholder="GB123456789" onChange={set('vatNumber')} /></label>
        <label>Message at the bottom<input value={v.receiptFooter} maxLength={200} placeholder="Thank you for visiting" onChange={set('receiptFooter')} /></label>
        <label>Table service charge (%)<input inputMode="decimal" value={v.service} onChange={set('service')} /></label>
        <label>Standard float (£), left in the drawer at each Z read and carried over<input inputMode="decimal" value={v.float} onChange={set('float')} /></label>
        <label className="bo-check"><input type="checkbox" checked={c25} onChange={(e) => setC25(e.target.checked)} /> Challenge 25 reminder the first time alcohol goes on a bill</label>
        <label className="bo-check"><input type="checkbox" checked={svcPin} onChange={(e) => setSvcPin(e.target.checked)} /> Removing service charge needs a supervisor's PIN</label>
        <div className="bo-muted">Licensed hours for alcohol. Days left unticked have no limit set on the tills; a closing time before the opening time is the next morning. A manager can allow alcohol on a bill outside these hours, with a reason.</div>
        <table className="bo-table bo-hours"><tbody>{hours.map((h, dow) => (
          <tr key={dow}>
            <td><label className="bo-check"><input type="checkbox" checked={h.on} onChange={(e) => setHours(hours.map((x, i) => (i === dow ? { ...x, on: e.target.checked } : x)))} /> {DAYS[dow]}</label></td>
            <td><input type="time" value={h.opens} disabled={!h.on} onChange={(e) => setHours(hours.map((x, i) => (i === dow ? { ...x, opens: e.target.value } : x)))} /></td>
            <td><input type="time" value={h.closes} disabled={!h.on} onChange={(e) => setHours(hours.map((x, i) => (i === dow ? { ...x, closes: e.target.value } : x)))} /></td>
          </tr>))}</tbody></table>
        {act.error && <div className="bo-error">{act.error}</div>}
        <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy}>Save</button></div>
      </form>
      <LogoEditor site={site} onChanged={onLogo} onSignedOut={onSignedOut} />
    </Modal>
  );
}

interface ZRow {
  id: number; site: string; site_name: string; number: number; from_at: string; to_at: string; made_by: string;
  cash_expected: number; cash_counted: number; variance: number; variance_reason: string | null;
  totals: { total_pence: number; bills: number; service_pence: number; payments: { tender: string; pence: number }[];
    vat: { code: string; rate_bp: number; gross_pence: number; vat_pence: number }[]; voids: { count: number; pence: number }; no_sales: number; service_removed: number;
    by_category: { category: string; qty: number; pence: number }[] };
}

export function Reports({ sites, onSignedOut }: PageProps) {
  const [site, setSite] = useState('');
  const [open, setOpen] = useState<ZRow | null>(null);
  const list = useLoad(() => adminCall<{ reports: ZRow[] }>('GET', `/reports${site ? `?site=${site}` : ''}`), [site], onSignedOut);
  const tender = (z: ZRow, t: string) => z.totals.payments.find((p) => p.tender === t)?.pence ?? 0;
  return (
    <section>
      <div className="bo-head"><h1>Z reads</h1></div>
      <p className="bo-muted">Each Z read closes a site's trading day. It is worked out from the bills themselves and can never be changed.</p>
      <div className="bo-filters"><SiteSelect sites={sites} value={site} onChange={setSite} /></div>
      {list.error && <div className="bo-error">{list.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Z</th><th>Closed</th><th>By</th><th className="num">Takings</th><th className="num">Card</th><th className="num">Cash</th><th className="num">Cash difference</th><th className="num">Voids</th></tr></thead>
        <tbody>{list.data?.reports.map((z) => (
          <tr key={z.id} className="click" onClick={() => setOpen(z)}>
            <td>{z.site_name}</td><td className="mono">{z.number}</td><td>{when(z.to_at)}</td><td>{z.made_by}</td>
            <td className="num">{pounds(z.totals.total_pence)}</td><td className="num">{pounds(tender(z, 'card'))}</td><td className="num">{pounds(tender(z, 'cash'))}</td>
            <td className={`num ${z.variance ? 'bo-bad' : ''}`}>{z.variance ? `${z.variance < 0 ? '-' : '+'}${pounds(Math.abs(z.variance))}` : '–'}</td>
            <td className="num">{z.totals.voids.count ? `${z.totals.voids.count} · ${pounds(z.totals.voids.pence)}` : ''}</td>
          </tr>
        ))}</tbody>
      </table>
      {open && <Modal title={`${open.site_name}: Z read ${open.number}`} onClose={() => setOpen(null)}>
        <p className="bo-muted">{when(open.from_at)} to {when(open.to_at)}, by {open.made_by}</p>
        <table className="bo-table compact"><tbody>
          <tr><td>Takings</td><td className="num"><b>{pounds(open.totals.total_pence)}</b></td></tr>
          <tr><td>Bills</td><td className="num">{open.totals.bills}</td></tr>
          <tr><td>Service charge</td><td className="num">{pounds(open.totals.service_pence)}</td></tr>
          {open.totals.payments.map((p) => <tr key={p.tender}><td>{tenderName(p.tender)}</td><td className="num">{pounds(p.pence)}</td></tr>)}
          {open.totals.vat.map((v) => <tr key={`${v.code}${v.rate_bp}`}><td>VAT {v.rate_bp / 100}% on {pounds(v.gross_pence)}</td><td className="num">{pounds(v.vat_pence)}</td></tr>)}
          <tr><td>Cash counted / expected</td><td className="num">{pounds(open.cash_counted)} / {pounds(open.cash_expected)}</td></tr>
          {open.variance !== 0 && <tr><td>Cash difference</td><td className="num bo-bad">{pounds(open.variance)} “{open.variance_reason}”</td></tr>}
          <tr><td>Voids</td><td className="num">{open.totals.voids.count} · {pounds(open.totals.voids.pence)}</td></tr>
          <tr><td>Service charge removed</td><td className="num">{open.totals.service_removed}</td></tr>
          <tr><td>No sales</td><td className="num">{open.totals.no_sales}</td></tr>
        </tbody></table>
        <h3>By category</h3>
        <table className="bo-table compact"><tbody>{open.totals.by_category.map((c) => (
          <tr key={c.category}><td>{c.category}</td><td className="num">{c.qty}</td><td className="num">{pounds(c.pence)}</td></tr>
        ))}</tbody></table>
      </Modal>}
    </section>
  );
}
