import { ManualCardsPage } from './ManualCards';
import { useCallback, useEffect, useState } from 'react';
import { adminCall, AdminError, type Me, type Site } from './api';
import { Activity, Devices, Managers, Printers, Staff } from './Pages';
import { Reports, Sites } from './Sites';
import { Discounts } from './Discounts';
import { FloorPlan } from './FloorPlan';
import { Layouts } from './Layouts';
import { Integrations } from './Integrations';
import { WorkforcePage } from './Workforce';
import { LeatPage } from './Leat';
import { ImportPage, Products } from './Products';
import { AccommodationPage, OptionsPage, RefusalsPage } from './Options';
import './admin.css';

type Page = 'accommodation' | 'manualcards' | 'leat' | 'options' | 'refusals' | 'products' | 'indicater' | 'workforce' | 'layouts' | 'tables' | 'discounts' | 'import' | 'staff' | 'devices' | 'printers' | 'sites' | 'reports' | 'managers' | 'activity';
const PAGES: { id: Page; label: string; adminOnly?: boolean }[] = [
  { id: 'products', label: 'Products & prices' },
  { id: 'options', label: 'Options & notes' },
  { id: 'layouts', label: 'Till layouts' },
  { id: 'tables', label: 'Table plans' },
  { id: 'discounts', label: 'Discounts' },
  { id: 'import', label: 'Import from Tevalis' },
  { id: 'indicater', label: 'IndiCater' },
  { id: 'workforce', label: 'Workforce clocking' },
  { id: 'leat', label: 'Leat' },
  { id: 'staff', label: 'Staff' },
  { id: 'devices', label: 'Tills & screens' },
  { id: 'printers', label: 'Printers' },
  { id: 'reports', label: 'Z reads' },
  { id: 'refusals', label: 'Refusals register' },
  { id: 'accommodation', label: 'Accommodation' },
  { id: 'manualcards', label: 'Cards taken offline' },
  { id: 'sites', label: 'Sites & receipts' },
  { id: 'managers', label: 'Managers', adminOnly: true },
  { id: 'activity', label: 'Activity' },
];

interface State { setupNeeded: boolean; setupEnabled: boolean; me: Me | null }

export function Admin() {
  const [state, setState] = useState<State | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const pageFromUrl = () => (PAGES.find((p) => location.pathname === `/admin/${p.id}`)?.id ?? 'products');
  const [page, setPage] = useState<Page>(pageFromUrl);

  const refresh = useCallback(async () => {
    const s = await adminCall<State>('GET', '/state');
    setState(s);
    if (s.me) setSites((await adminCall<{ sites: Site[] }>('GET', '/sites')).sites);
  }, []);
  useEffect(() => { refresh().catch(() => setState({ setupNeeded: false, setupEnabled: false, me: null })); }, [refresh]);
  useEffect(() => {
    const onPop = () => setPage(pageFromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const go = (p: Page) => { history.pushState(null, '', `/admin/${p}`); setPage(p); };

  if (!state) return <div className="bo bo-centre">Loading…</div>;
  if (state.setupNeeded) return <Setup enabled={state.setupEnabled} onDone={refresh} />;
  if (!state.me) return <SignIn onDone={refresh} />;
  if (state.me.must_change_password) return <ChangePassword forced onDone={refresh} />;

  const me = state.me;
  const signOut = async () => { await adminCall('POST', '/logout').catch(() => {}); refresh(); };
  const props = { me, sites, onSignedOut: refresh };
  return (
    <div className="bo bo-shell">
      <aside className="bo-nav">
        <div className="bo-brand">EposInn<span>Home Office</span></div>
        {PAGES.filter((p) => !p.adminOnly || me.role === 'admin').map((p) => (
          <button key={p.id} className={page === p.id ? 'on' : ''} onClick={() => go(p.id)}>{p.label}</button>
        ))}
        <div className="bo-me">
          <div>{me.display_name}</div>
          <div className="bo-muted">{me.email}</div>
          <button className="bo-link" onClick={signOut}>Sign out</button>
        </div>
      </aside>
      <main className="bo-main">
        <Guard onSignedOut={refresh}>
          {page === 'products' && <Products {...props} />}
          {page === 'options' && <OptionsPage {...props} />}
          {page === 'refusals' && <RefusalsPage {...props} />}
          {page === 'import' && <ImportPage {...props} />}
          {page === 'staff' && <Staff {...props} />}
          {page === 'devices' && <Devices {...props} />}
          {page === 'printers' && <Printers {...props} />}
          {page === 'discounts' && <Discounts {...props} />}
          {page === 'layouts' && <Layouts {...props} />}
          {page === 'indicater' && <Integrations {...props} />}
          {page === 'workforce' && <WorkforcePage {...props} />}
          {page === 'leat' && <LeatPage {...props} />}
          {page === 'accommodation' && <AccommodationPage {...props} />}
          {page === 'manualcards' && <ManualCardsPage {...props} />}
          {page === 'tables' && <FloorPlan {...props} />}
          {page === 'reports' && <Reports {...props} />}
          {page === 'sites' && <Sites {...props} onSaved={refresh} />}
          {page === 'managers' && me.role === 'admin' && <Managers {...props} />}
          {page === 'activity' && <Activity {...props} />}
        </Guard>
      </main>
    </div>
  );
}

// If any request finds the session has expired, go back to sign-in.
function Guard({ children, onSignedOut }: { children: React.ReactNode; onSignedOut: () => void }) {
  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent) => { if (e.reason instanceof AdminError && e.reason.status === 401) onSignedOut(); };
    window.addEventListener('unhandledrejection', onRejection);
    return () => window.removeEventListener('unhandledrejection', onRejection);
  }, [onSignedOut]);
  return <>{children}</>;
}

function useForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  };
  return { error, busy, run };
}

function Setup({ enabled, onDone }: { enabled: boolean; onDone: () => void }) {
  const f = useForm();
  const [v, setV] = useState({ code: '', name: '', email: '', password: '', again: '' });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  if (!enabled) {
    return <div className="bo bo-centre"><div className="bo-card bo-narrow"><h1>Set-up</h1>
      <p>No managers exist yet. To create the first one, add an <code>ADMIN_SETUP_CODE</code> variable on the server, then reload this page.</p></div></div>;
  }
  return (
    <div className="bo bo-centre">
      <form className="bo-card bo-narrow" onSubmit={(e) => { e.preventDefault(); f.run(async () => {
        if (v.password !== v.again) throw new Error('The passwords do not match');
        await adminCall('POST', '/setup', { code: v.code, name: v.name, email: v.email, password: v.password });
        onDone();
      }); }}>
        <h1>Create the first manager</h1>
        <p className="bo-muted">This works once. Everyone else is added from inside the back office.</p>
        <label>Set-up code<input value={v.code} onChange={set('code')} autoComplete="off" required /></label>
        <label>Your name<input value={v.name} onChange={set('name')} required /></label>
        <label>Work email<input type="email" value={v.email} onChange={set('email')} autoComplete="username" required /></label>
        <label>Password (12 or more characters)<input type="password" value={v.password} onChange={set('password')} minLength={12} maxLength={72} autoComplete="new-password" required /></label>
        <label>Password again<input type="password" value={v.again} onChange={set('again')} autoComplete="new-password" required /></label>
        {f.error && <div className="bo-error">{f.error}</div>}
        <button className="bo-btn primary" disabled={f.busy}>Create manager</button>
      </form>
    </div>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const f = useForm();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'code' | 'enrol'>('password');
  const [enrol, setEnrol] = useState<{ secret: string; otpauth: string } | null>(null);

  const submit = () => f.run(async () => {
    const r = await adminCall<{ status: string; secret?: string; otpauth?: string }>('POST', '/login',
      { email, password, ...(step === 'password' ? {} : { code }) });
    if (r.status === 'ok') { onDone(); return; }
    if (r.status === 'enrol') { setEnrol({ secret: r.secret!, otpauth: r.otpauth! }); setStep('enrol'); return; }
    if (r.status === 'need_code') { setStep('code'); return; }
  });

  return (
    <div className="bo bo-centre">
      <form className="bo-card bo-narrow" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <h1>EposInn Home Office</h1>
        {step === 'password' && (<>
          <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus /></label>
          <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
        </>)}
        {step === 'enrol' && enrol && (<>
          <p><strong>Set up your authenticator app.</strong> Every sign-in needs a code from it, as well as your password.</p>
          <ol className="bo-steps">
            <li>On your phone, open Google Authenticator or Microsoft Authenticator (free from the app store).</li>
            <li>Add an account, choose <em>enter a setup key</em>, and type this key (time-based):
              <div className="bo-secret">{enrol.secret.match(/.{1,4}/g)!.join(' ')}</div>
              On a phone you can <a href={enrol.otpauth}>tap here</a> instead.</li>
            <li>Type the 6-digit code it shows.</li>
          </ol>
        </>)}
        {step !== 'password' && (
          <label>6-digit code<input inputMode="numeric" pattern="\d{6}" maxLength={6} value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" required autoFocus /></label>
        )}
        {f.error && <div className="bo-error">{f.error}</div>}
        <button className="bo-btn primary" disabled={f.busy}>{step === 'password' ? 'Continue' : 'Sign in'}</button>
      </form>
    </div>
  );
}

export function ChangePassword({ forced, onDone }: { forced?: boolean; onDone: () => void }) {
  const f = useForm();
  const [v, setV] = useState({ current: '', next: '', again: '' });
  return (
    <div className="bo bo-centre">
      <form className="bo-card bo-narrow" onSubmit={(e) => { e.preventDefault(); f.run(async () => {
        if (v.next !== v.again) throw new Error('The new passwords do not match');
        await adminCall('POST', '/password', { current: v.current, next: v.next });
        onDone();
      }); }}>
        <h1>Choose your own password</h1>
        {forced && <p className="bo-muted">You were given a temporary password. Choose one only you know.</p>}
        <label>Current password<input type="password" value={v.current} onChange={(e) => setV({ ...v, current: e.target.value })} autoComplete="current-password" required /></label>
        <label>New password (12 or more characters)<input type="password" minLength={12} maxLength={72} value={v.next} onChange={(e) => setV({ ...v, next: e.target.value })} autoComplete="new-password" required /></label>
        <label>New password again<input type="password" value={v.again} onChange={(e) => setV({ ...v, again: e.target.value })} autoComplete="new-password" required /></label>
        {f.error && <div className="bo-error">{f.error}</div>}
        <button className="bo-btn primary" disabled={f.busy}>Save password</button>
      </form>
    </div>
  );
}
