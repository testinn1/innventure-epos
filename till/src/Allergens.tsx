import { useState } from 'react';
import type { Allergens, MenuItem } from './api';

/**
 * Allergens from IndiCater, matched by PLU. Shown as information for staff: the recipe in
 * IndiCater is the record, and anything missing there is said plainly rather than guessed.
 */
export function AllergenInfo({ allergens, compact = false }: { allergens?: Allergens | null; compact?: boolean }) {
  if (!allergens) return <div className="allergen none">No allergen information from IndiCater for this item. Check with the kitchen.</div>;
  const diet = [allergens.vegan ? 'Vegan' : allergens.vegetarian ? 'Vegetarian' : null].filter(Boolean);
  return (
    <div className={`allergen ${compact ? 'compact' : ''}`}>
      <div><b>Contains:</b> {allergens.contains.length ? allergens.contains.map((a) => <span key={a} className="atag">{a}</span>) : allergens.missing.length ? 'none recorded' : 'none of the 14'}</div>
      {allergens.may_contain.length > 0 && <div><b>May contain:</b> {allergens.may_contain.map((a) => <span key={a} className="atag may">{a}</span>)}</div>}
      {allergens.missing.length > 0 && <div className="amissing">Not recorded in IndiCater yet: {allergens.missing.join(', ')}. Check with the kitchen.</div>}
      {diet.length > 0 && <div className="adiet">{diet.join(' · ')}</div>}
    </div>
  );
}

export function AllergenFinder({ menu, onClose }: { menu: MenuItem[]; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [free, setFree] = useState<string | null>(null);
  const names = [...new Set(menu.flatMap((i) => [...(i.allergens?.contains ?? []), ...(i.allergens?.may_contain ?? []), ...(i.allergens?.free_from ?? [])]))].sort();
  // "Free from" only shows items IndiCater positively records as not containing it.
  const shown = menu.filter((i) => (!q || i.name.toLowerCase().includes(q.toLowerCase())) && (!free || (i.allergens &&
    (i.allergens.free_from ?? []).includes(free) && !i.allergens.contains.includes(free) && !i.allergens.may_contain.includes(free))));
  return (
    <div className="overlay">
      <div className="dialog allergens-dialog">
        <div className="pin-title">Allergens</div>
        <input className="text-input" placeholder="Search the menu" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <div className="seg-wrap">
          <button className={`chip ${free === null ? 'on' : ''}`} onClick={() => setFree(null)}>Everything</button>
          {names.map((n) => <button key={n} className={`chip ${free === n ? 'on' : ''}`} onClick={() => setFree(n)}>Free from {n.toLowerCase()}</button>)}
        </div>
        <div className="allergen-list">
          {shown.slice(0, 80).map((i) => (
            <div key={i.plu} className="allergen-row"><div className="aname">{i.name}</div><AllergenInfo allergens={i.allergens} compact /></div>
          ))}
          {shown.length === 0 && <div className="muted">Nothing matches.</div>}
        </div>
        {free && <div className="muted small">Only items IndiCater records as not containing {free.toLowerCase()} are shown. Always check with the kitchen for a serious allergy.</div>}
        <button className="btn wide" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
