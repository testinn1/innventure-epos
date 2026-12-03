import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { Admin } from './admin/Admin';
import './styles.css';

// /admin is the Home Office back office; everything else is the till.
const isAdmin = location.pathname === '/admin' || location.pathname.startsWith('/admin/');
createRoot(document.getElementById('root')!).render(<StrictMode>{isAdmin ? <Admin /> : <App />}</StrictMode>);

// Tills stay open all day: look for a new version every few minutes and load it when the
// screen is quiet (no dialog open, nobody typing), so fixes reach every till without a refresh.
const current = document.querySelector<HTMLScriptElement>('script[type=module][src]')?.getAttribute('src') ?? '';
let lastTouch = Date.now();
for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true });
window.setInterval(async () => {
  try {
    const html = await (await fetch('/', { cache: 'no-store' })).text();
    const latest = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
    const quiet = Date.now() - lastTouch > 60_000 && !document.querySelector('.overlay, .bo-modal');
    if (latest && current && latest !== current && quiet) location.reload();
  } catch { /* offline: try again later */ }
}, 5 * 60_000);
