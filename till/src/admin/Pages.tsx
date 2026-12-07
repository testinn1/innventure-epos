import { useState } from 'react';
import { adminCall, when } from './api';
import { Modal, type PageProps, ShowOnce, SiteSelect, useAction, useLoad } from './shared';

const ROLES = ['team', 'supervisor', 'manager', 'admin'] as const;
const ROLE_LABEL: Record<string, string> = { team: 'Team', supervisor: 'Supervisor', manager: 'Manager', admin: 'Admin' };

// ------------------------------------------------------------------ staff

interface StaffRow { id: number; display_name: string; active: boolean; sites: { site: string; role: string }[] }

export function Staff({ sites, onSignedOut }: PageProps) {
  const [site, setSite] = useState('');
  const [adding, setAdding] = useState(false);
  const [pin, setPin] = useState<{ name: string; pin: string } | null>(null);
  const [roles, setRoles] = useState<StaffRow | null>(null);
  const list = useLoad(() => adminCall<{ staff: StaffRow[] }>('GET', `/staff${site ? `?site=${site}` : ''}`), [site], onSignedOut);
  const act = useAction(onSignedOut);
  const siteName = (code: string) => sites.find((s) => s.code === code)?.name ?? code;

  return (
    <section>
      <div className="bo-head"><h1>Staff</h1><button className="bo-btn primary" onClick={() => setAdding(true)}>Add staff</button></div>
      <p className="bo-muted">Staff sign in on the tills with a 6-digit PIN. Supervisors and above can approve voids and no-sales.</p>
      <div className="bo-filters"><SiteSelect sites={sites} value={site} onChange={setSite} /></div>
      {(list.error || act.error) && <div className="bo-error">{list.error ?? act.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Name</th><th>Sites and roles</th><th>Status</th><th /></tr></thead>
        <tbody>{list.data?.staff.map((s) => (
          <tr key={s.id} className={s.active ? '' : 'off'}>
            <td>{s.display_name}</td>
            <td>{s.sites.map((x) => `${siteName(x.site)} (${ROLE_LABEL[x.role]})`).join(', ')}</td>
            <td>{s.active ? 'Active' : 'Switched off'}</td>
            <td className="bo-row-actions">
              <button className="bo-btn small" onClick={() => setRoles(s)}>Sites &amp; roles</button>
              <button className="bo-btn small" disabled={act.busy} onClick={() => act.run(async () => {
                const r = await adminCall<{ pin: string }>('POST', `/staff/${s.id}`, { resetPin: true, active: true });
                setPin({ name: s.display_name, pin: r.pin }); list.reload();
              })}>New PIN</button>
              <button className="bo-btn small" disabled={act.busy} onClick={() => act.run(async () => {
                await adminCall('POST', `/staff/${s.id}`, { active: !s.active }); list.reload();
              })}>{s.active ? 'Switch off' : 'Switch on'}</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
      {adding && <AddStaff sites={sites} defaultSite={site} onSignedOut={onSignedOut} onClose={() => setAdding(false)}
        onAdded={(name, p) => { setAdding(false); setPin({ name, pin: p }); list.reload(); }} />}
      {pin && <Modal title={`PIN for ${pin.name}`} onClose={() => setPin(null)}>
        <ShowOnce label="Their PIN" value={pin.pin} note="Tell them in person. It is not stored anywhere readable and will not be shown again. If it is lost, give them a new PIN." />
      </Modal>}
      {roles && <Roles staff={roles} sites={sites} onSignedOut={onSignedOut} onClose={() => { setRoles(null); list.reload(); }} />}
    </section>
  );
}

function AddStaff({ sites, defaultSite, onAdded, onClose, onSignedOut }: { sites: PageProps['sites']; defaultSite: string; onAdded: (name: string, pin: string) => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [v, setV] = useState({ name: '', site: defaultSite || sites[0]?.code || '', role: 'team' });
  return (
    <Modal title="Add staff" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const r = await adminCall<{ pin: string }>('POST', '/staff', v);
        onAdded(v.name, r.pin);
      }); }}>
        <label>Name as it shows on the till<input value={v.name} maxLength={60} onChange={(e) => setV({ ...v, name: e.target.value })} required autoFocus /></label>
        <label>Site<SiteSelect sites={sites} value={v.site} onChange={(site) => setV({ ...v, site })} all={null} /></label>
        <label>Role<select value={v.role} onChange={(e) => setV({ ...v, role: e.target.value })}>
          {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
        {act.error && <div className="bo-error">{act.error}</div>}
        <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy}>Add and show PIN</button></div>
      </form>
    </Modal>
  );
}

function Roles({ staff, sites, onClose, onSignedOut }: { staff: StaffRow; sites: PageProps['sites']; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [current, setCurrent] = useState(() => Object.fromEntries(staff.sites.map((s) => [s.site, s.role])) as Record<string, string>);
  const change = (site: string, role: string) => act.run(async () => {
    await adminCall('POST', `/staff/${staff.id}/sites/${site}`, { role: role || null });
    setCurrent((c) => { const n = { ...c }; if (role) n[site] = role; else delete n[site]; return n; });
  });
  return (
    <Modal title={`${staff.display_name}: sites and roles`} onClose={onClose}>
      <p className="bo-muted">Staff can work at more than one site, with a different role at each.</p>
      {act.error && <div className="bo-error">{act.error}</div>}
      <table className="bo-table compact"><tbody>{sites.map((s) => (
        <tr key={s.code}><td>{s.name}</td><td>
          <select value={current[s.code] ?? ''} disabled={act.busy} onChange={(e) => change(s.code, e.target.value)}>
            <option value="">Does not work here</option>
            {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
          </select></td></tr>
      ))}</tbody></table>
    </Modal>
  );
}

// ------------------------------------------------------------------ devices

interface DeviceRow { id: string; site: string; name: string; kind: string; station: string | null; enrolled_at: string | null; revoked_at: string | null; last_seen_at: string | null; code_waiting: boolean; receipt_printer_id: string | null; dojo_terminal_id: string | null; training?: boolean }
interface Terminal { id: string; tid: string | null; name: string | null; status: string }
const KIND_LABEL = (d: { kind: string; station: string | null }) => d.kind === 'till' ? 'Till' : d.kind === 'hub' ? 'Print hub' : d.station === 'bar' ? 'Bar screen' : 'Kitchen screen';

export function Devices({ sites, onSignedOut }: PageProps) {
  const list = useLoad(() => adminCall<{ devices: DeviceRow[] }>('GET', '/devices'), [], onSignedOut);
  const printers = useLoad(() => adminCall<{ printers: PrinterRow[] }>('GET', '/printers'), [], onSignedOut);
  const dojo = useLoad(() => adminCall<{ connected: boolean; terminals: Terminal[] }>('GET', '/dojo/terminals'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const usedBy = (tid: string, me: string) => list.data?.devices.find((x) => x.id !== me && !x.revoked_at && x.dojo_terminal_id === tid);
  const termLabel = (t: Terminal) => [t.name, t.tid ? `TID ${t.tid}` : null, t.status !== 'Available' ? t.status : null].filter(Boolean).join(' · ') || t.id;
  const [adding, setAdding] = useState(false);
  const [code, setCode] = useState<{ name: string; code: string; kind: string } | null>(null);
  const siteName = (c: string) => sites.find((s) => s.code === c)?.name ?? c;
  const status = (d: DeviceRow) => d.revoked_at ? 'Revoked' : d.enrolled_at ? (d.kind === 'hub' && d.last_seen_at ? `Last seen ${when(d.last_seen_at)}` : 'Set up') : d.code_waiting ? 'Waiting for code' : 'Code expired';

  return (
    <section>
      <div className="bo-head"><h1>Tills &amp; screens</h1><button className="bo-btn primary" onClick={() => setAdding(true)}>Add a till or screen</button></div>
      <p className="bo-muted">Each till, kitchen screen and print hub is set up once with a code from here. Revoke a lost or stolen one and it stops working at once.</p>
      {(list.error || act.error) && <div className="bo-error">{list.error ?? act.error}</div>}
      {dojo.data?.connected && dojo.data.terminals.length === 0 && <div className="bo-card">Dojo is connected but lists no card machines. A Dojo test (sandbox) account has none until Dojo assigns one; on the live account, ask Dojo to enable the machines for the Terminals API.</div>}
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Name</th><th>Type</th><th>Status</th><th>Receipts print on</th><th>Card machine</th><th>Training</th><th /></tr></thead>
        <tbody>{list.data?.devices.map((d) => (
          <tr key={d.id} className={d.revoked_at ? 'off' : ''}>
            <td>{siteName(d.site)}</td><td>{d.name}</td><td>{KIND_LABEL(d)}</td><td>{status(d)}</td>
            <td>{d.kind === 'till' && !d.revoked_at && (
              <select value={d.receipt_printer_id ?? ''} disabled={act.busy} onChange={(e) => act.run(async () => {
                await adminCall('POST', `/devices/${d.id}`, { receiptPrinterId: e.target.value || null }); list.reload();
              })}>
                <option value="">The site's first receipt printer</option>
                {printers.data?.printers.filter((p) => p.site === d.site && p.station === 'receipt' && p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>)}</td>
            <td>{d.kind === 'till' && !d.revoked_at && (dojo.data?.connected ? (
              <select value={d.dojo_terminal_id ?? ''} disabled={act.busy} onChange={(e) => act.run(async () => {
                await adminCall('POST', `/devices/${d.id}`, { dojoTerminalId: e.target.value || null }); list.reload();
              })}>
                <option value="">None (cash only)</option>
                {d.dojo_terminal_id && !dojo.data.terminals.some((t) => t.id === d.dojo_terminal_id) &&
                  <option value={d.dojo_terminal_id}>No longer on the Dojo account</option>}
                {dojo.data.terminals.map((t) => {
                  const other = usedBy(t.id, d.id);
                  return <option key={t.id} value={t.id}>{termLabel(t)}{other ? ` (also on ${other.name})` : ''}</option>;
                })}
              </select>) : <span className="bo-muted">{dojo.error ?? 'Dojo not connected'}</span>)}</td>
            <td>{d.kind === 'till' && !d.revoked_at && <label className="bo-check" title="Practice mode: no real sales, cash only, left out of the figures">
              <input type="checkbox" checked={!!d.training} disabled={act.busy} onChange={(e) => act.run(async () => {
                await adminCall('POST', `/devices/${d.id}`, { training: e.target.checked }); list.reload();
              })} /> Training</label>}</td>
            <td>{!d.revoked_at && <button className="bo-btn small danger" disabled={act.busy} onClick={() => {
              if (confirm(`Revoke ${d.name}? It will stop working straight away.`)) act.run(async () => { await adminCall('POST', `/devices/${d.id}/revoke`, {}); list.reload(); });
            }}>Revoke</button>}</td>
          </tr>
        ))}</tbody>
      </table>
      {adding && <AddDevice sites={sites} onSignedOut={onSignedOut} onClose={() => setAdding(false)}
        onAdded={(c) => { setAdding(false); setCode(c); list.reload(); }} />}
      {code && <Modal title={`Set-up code for ${code.name}`} onClose={() => setCode(null)}>
        <ShowOnce label="Set-up code" value={code.code}
          note={code.kind === 'hub'
            ? 'On the hub PC, run install.ps1 and enter this code when asked. It works once, within 15 minutes.'
            : 'On the till or screen, open the EposInn address and type this code. It works once, within 15 minutes.'} />
      </Modal>}
    </section>
  );
}

function AddDevice({ sites, onAdded, onClose, onSignedOut }: { sites: PageProps['sites']; onAdded: (c: { name: string; code: string; kind: string }) => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [v, setV] = useState({ site: sites[0]?.code ?? '', name: '', kind: 'till' });
  return (
    <Modal title="Add a till or screen" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        const r = await adminCall<{ code: string }>('POST', '/devices', v);
        onAdded({ name: v.name, code: r.code, kind: v.kind });
      }); }}>
        <label>Site<SiteSelect sites={sites} value={v.site} onChange={(site) => setV({ ...v, site })} all={null} /></label>
        <label>Type<select value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value })}>
          <option value="till">Till or tablet</option><option value="kitchen">Kitchen screen</option>
          <option value="bar">Bar screen</option><option value="hub">Print hub (one per site)</option></select></label>
        <label>Name<input value={v.name} maxLength={60} placeholder="e.g. Bar till 1" onChange={(e) => setV({ ...v, name: e.target.value })} required /></label>
        {act.error && <div className="bo-error">{act.error}</div>}
        <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy}>Get set-up code</button></div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ printers

export interface PrinterRow { id: string; site: string; name: string; station: string; host: string; port: number; language: string; columns: number; model: string | null; active: boolean; last_status: string | null; last_error: string | null }

export function Printers({ sites, onSignedOut }: PageProps) {
  const list = useLoad(() => adminCall<{ printers: PrinterRow[] }>('GET', '/printers'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const siteName = (c: string) => sites.find((s) => s.code === c)?.name ?? c;
  return (
    <section>
      <div className="bo-head"><h1>Printers</h1><button className="bo-btn primary" onClick={() => setAdding(true)}>Add printer</button></div>
      <p className="bo-muted">Kitchen and bar printers must have a fixed address on the pub's network. The site's print hub sends tickets to them.</p>
      {(list.error || act.error) && <div className="bo-error">{list.error ?? act.error}</div>}
      {note && <div className="bo-card ok">{note}</div>}
      <table className="bo-table">
        <thead><tr><th>Site</th><th>Name</th><th>For</th><th>Address</th><th>Type</th><th>Last job</th><th /></tr></thead>
        <tbody>{list.data?.printers.map((p) => (
          <tr key={p.id} className={p.active ? '' : 'off'}>
            <td>{siteName(p.site)}</td><td>{p.name}<div className="bo-muted">{p.model}</div></td>
            <td>{p.station === 'kitchen' ? 'Kitchen' : p.station === 'bar' ? 'Bar' : 'Receipts'}</td>
            <td className="mono">{p.host}:{p.port}</td>
            <td>{p.language === 'escpos-impact' ? 'Impact (red ink)' : 'Thermal'}, {p.columns} chars</td>
            <td>{p.last_status === 'failed' ? <span className="bo-bad">Failed: {p.last_error}</span> : p.last_status ?? ''}</td>
            <td className="bo-row-actions">
              <button className="bo-btn small" disabled={act.busy || !p.active} onClick={() => act.run(async () => {
                await adminCall('POST', `/printers/${p.id}/test`, {}); setNote(`Test page sent to ${p.name}. It prints within a few seconds if the hub and printer are on.`); setTimeout(list.reload, 4000);
              })}>Print test</button>
              <button className="bo-btn small" disabled={act.busy} onClick={() => act.run(async () => { await adminCall('POST', `/printers/${p.id}`, { active: !p.active }); list.reload(); })}>
                {p.active ? 'Switch off' : 'Switch on'}</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
      {adding && <AddPrinter sites={sites} onSignedOut={onSignedOut} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); list.reload(); }} />}
    </section>
  );
}

function AddPrinter({ sites, onAdded, onClose, onSignedOut }: { sites: PageProps['sites']; onAdded: () => void; onClose: () => void; onSignedOut: () => void }) {
  const act = useAction(onSignedOut);
  const [v, setV] = useState({ site: sites[0]?.code ?? '', name: '', station: 'kitchen', host: '', type: 'impact', model: '' });
  return (
    <Modal title="Add printer" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
        await adminCall('POST', '/printers', { ...v, model: v.model || null });
        onAdded();
      }); }}>
        <label>Site<SiteSelect sites={sites} value={v.site} onChange={(site) => setV({ ...v, site })} all={null} /></label>
        <label>Name<input value={v.name} maxLength={40} placeholder="e.g. Kitchen" onChange={(e) => setV({ ...v, name: e.target.value })} required /></label>
        <label>Prints<select value={v.station} onChange={(e) => setV({ ...v, station: e.target.value })}>
          <option value="kitchen">Kitchen tickets</option><option value="bar">Bar tickets</option><option value="receipt">Receipts</option></select></label>
        <label>Network address<input value={v.host} placeholder="192.168.1.50" onChange={(e) => setV({ ...v, host: e.target.value.trim() })} required /></label>
        <label>Type<select value={v.type} onChange={(e) => setV({ ...v, type: e.target.value })}>
          <option value="impact">Impact kitchen printer (Bixolon SRP-275, Epson TM-U220)</option>
          <option value="thermal">Thermal receipt printer (Epson TM-T20/T88 and compatibles)</option></select></label>
        <label>Model (optional)<input value={v.model} maxLength={60} onChange={(e) => setV({ ...v, model: e.target.value })} /></label>
        {act.error && <div className="bo-error">{act.error}</div>}
        <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy}>Add printer</button></div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ managers

interface ManagerRow { id: number; email: string; display_name: string; role: string; active: boolean; totp_enabled: boolean; locked_until: string | null; last_login_at: string | null }

/** A readable temporary password, made in the browser and shown once. */
function tempPassword() {
  const words = 'amber,basil,cedar,delta,ember,fable,grove,harbor,ivory,juniper,kestrel,lumen,maple,nectar,orchid,pebble,quartz,raven,saffron,tundra,umber,violet,willow,yarrow'.split(',');
  const r = crypto.getRandomValues(new Uint32Array(5));
  return `${words[r[0]! % words.length]}-${words[r[1]! % words.length]}-${words[r[2]! % words.length]}-${1000 + (r[3]! % 9000)}`;
}

export function Managers({ me, onSignedOut }: PageProps) {
  const list = useLoad(() => adminCall<{ managers: ManagerRow[] }>('GET', '/managers'), [], onSignedOut);
  const act = useAction(onSignedOut);
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState({ name: '', email: '', role: 'editor' });
  const [made, setMade] = useState<{ email: string; password: string } | null>(null);
  return (
    <section>
      <div className="bo-head"><h1>Managers</h1><button className="bo-btn primary" onClick={() => setAdding(true)}>Add manager</button></div>
      <p className="bo-muted">Managers sign in here with a password and an authenticator app. Editors look after products, staff, tills and printers; admins can also add managers.</p>
      {(list.error || act.error) && <div className="bo-error">{list.error ?? act.error}</div>}
      <table className="bo-table">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
        <tbody>{list.data?.managers.map((m) => (
          <tr key={m.id} className={m.active ? '' : 'off'}>
            <td>{m.display_name}</td><td>{m.email}</td><td>{m.role === 'admin' ? 'Admin' : 'Editor'}</td>
            <td>{!m.active ? 'Switched off' : m.locked_until && new Date(m.locked_until) > new Date() ? 'Locked (too many tries)' : m.totp_enabled ? 'Active' : 'Not signed in yet'}</td>
            <td>{when(m.last_login_at)}</td>
            <td className="bo-row-actions">{m.id !== me.id && (<>
              <button className="bo-btn small" disabled={act.busy} onClick={() => act.run(async () => { await adminCall('POST', `/managers/${m.id}`, { active: m.active, reset2fa: true }); list.reload(); })}>Reset authenticator</button>
              <button className="bo-btn small" disabled={act.busy} onClick={() => act.run(async () => { await adminCall('POST', `/managers/${m.id}`, { active: !m.active }); list.reload(); })}>{m.active ? 'Switch off' : 'Switch on'}</button>
            </>)}</td>
          </tr>
        ))}</tbody>
      </table>
      {adding && <Modal title="Add manager" onClose={() => setAdding(false)}>
        <form onSubmit={(e) => { e.preventDefault(); act.run(async () => {
          const password = tempPassword();
          await adminCall('POST', '/managers', { ...v, password });
          setAdding(false); setMade({ email: v.email, password }); setV({ name: '', email: '', role: 'editor' }); list.reload();
        }); }}>
          <label>Name<input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} required /></label>
          <label>Work email<input type="email" value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} required /></label>
          <label>Role<select value={v.role} onChange={(e) => setV({ ...v, role: e.target.value })}><option value="editor">Editor</option><option value="admin">Admin</option></select></label>
          {act.error && <div className="bo-error">{act.error}</div>}
          <div className="bo-actions"><button className="bo-btn primary" disabled={act.busy}>Add and show temporary password</button></div>
        </form>
      </Modal>}
      {made && <Modal title="Temporary password" onClose={() => setMade(null)}>
        <ShowOnce label={`For ${made.email}`} value={made.password}
          note="Give it to them in person or by phone, not by email. At first sign-in they set up their authenticator app and choose their own password. It will not be shown again." />
      </Modal>}
    </section>
  );
}

// ------------------------------------------------------------------ activity

interface Entry { seq: number; at: string; site: string | null; event: string; data: Record<string, unknown>; staff: string | null; approver: string | null; manager: string | null }

const EVENT_LABEL: Record<string, string> = {
  'line.void': 'Void', 'order.service_removed': 'Service charge removed', 'drawer.no_sale': 'No sale',
  'product.change': 'Product changed', 'site_product.change': 'Site price changed', 'staff.added': 'Staff added',
  'staff.changed': 'Staff changed', 'staff.role': 'Staff role', 'device.created': 'Till/screen added', 'device.revoked': 'Till/screen revoked',
  'printer.added': 'Printer added', 'printer.changed': 'Printer changed', 'admin.login': 'Manager signed in',
  'admin.login_failed': 'Failed manager sign-in', 'auth.pin_failed': 'Wrong PIN on a till', 'auth.device_locked': 'Till locked (wrong PINs)',
  'order.close': 'Bill closed', 'payment.take': 'Payment', 'line.add': 'Item rung in', 'order.open': 'Bill opened',
};

export function Activity({ onSignedOut }: PageProps) {
  const [event, setEvent] = useState('');
  const list = useLoad(() => adminCall<{ entries: Entry[] }>('GET', `/journal${event ? `?event=${event}` : ''}`), [event], onSignedOut);
  return (
    <section>
      <div className="bo-head"><h1>Activity</h1></div>
      <p className="bo-muted">Everything that changes money or settings is recorded here permanently and cannot be edited.</p>
      <div className="bo-filters">
        <select value={event} onChange={(e) => setEvent(e.target.value)}>
          <option value="">Everything</option>
          <option value="line.void">Voids</option><option value="order.service_removed">Service charge removed</option>
          <option value="drawer.no_sale">No sales</option><option value="payment.card_manual">Cards taken offline</option><option value="refund">Refunds</option><option value="site_product">Site prices</option>
          <option value="product">Products</option><option value="staff">Staff</option><option value="device">Tills &amp; screens</option>
          <option value="admin">Manager sign-ins</option><option value="auth">Till sign-ins</option>
        </select>
      </div>
      {list.error && <div className="bo-error">{list.error}</div>}
      <table className="bo-table compact">
        <thead><tr><th>When</th><th>Site</th><th>What</th><th>Who</th><th>Details</th></tr></thead>
        <tbody>{list.data?.entries.map((e) => (
          <tr key={e.seq}>
            <td className="nowrap">{when(e.at)}</td><td>{e.site ?? ''}</td><td>{EVENT_LABEL[e.event] ?? e.event}</td>
            <td>{e.manager ?? e.staff ?? ''}{e.approver ? `, approved by ${e.approver}` : ''}</td>
            <td className="bo-muted small">{detail(e)}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>
  );
}

function detail(e: Entry) {
  const d = e.data as Record<string, string | number | boolean | null>;
  const parts: string[] = [];
  if (d.name) parts.push(String(d.name));
  if (typeof d.qty === 'number' && d.plu) parts.push(`${d.qty} × PLU ${d.plu}`);
  if (d.reason) parts.push(`“${d.reason}”`);
  if (typeof d.price === 'number') parts.push(`£${(d.price / 100).toFixed(2)}`);
  if (typeof d.total === 'number') parts.push(`total £${(d.total / 100).toFixed(2)}`);
  if (typeof d.amount === 'number') parts.push(`${d.tender} £${(d.amount / 100).toFixed(2)}`);
  if (d.ip) parts.push(`from ${d.ip}`);
  return parts.join(' · ');
}
