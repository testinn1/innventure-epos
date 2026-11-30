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
