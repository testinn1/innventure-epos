import { useEffect, useRef, useState } from 'react';
import { api, ApiError, courseLabel, savedDevice, type KitchenFeed, type Ticket } from './api';

const POLL_MS = 3000;
const AMBER_MIN = 8;
const RED_MIN = 12;

export function Kitchen({ onUnknown }: { onUnknown: () => void }) {
  const device = savedDevice();
  const [feed, setFeed] = useState<KitchenFeed | null>(null);
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [bumping, setBumping] = useState<string | null>(null);
  const skew = useRef(0); // server clock minus ours, so ticket ages are right even if this screen's clock is off

  const load = async () => {
    try {
      const f = await api.kitchen();
      skew.current = Date.parse(f.now) - Date.now();
      setFeed(f);
      setOffline(false);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'device_unknown') onUnknown();
      setOffline(true);
    }
  };

  useEffect(() => {
    load();
    const poll = window.setInterval(load, POLL_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { window.clearInterval(poll); window.clearInterval(tick); };
  }, []);

  const bump = async (t: Ticket, course: string) => {
    const k = `${t.orderId}:${course}`;
    setBumping(k);
    try {
      await api.bump(t.orderId, course as never);
      await load();
    } catch {
      setOffline(true);
    } finally {
      setBumping(null);
    }
  };

  const serverNow = now + skew.current;
  const mins = (iso: string) => Math.max(0, Math.floor((serverNow - Date.parse(iso)) / 60000));
  const clock = new Date(serverNow).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="kds">
      <header className="topbar">
        <div className="site">{device?.station === 'bar' ? 'Bar' : 'Kitchen'}</div>
        <div className="muted">{device?.name}</div>
        <div className="spacer" />
        {offline && <div className="offline">Not connected: retrying</div>}
        <div className="muted">{feed?.tickets.length ?? 0} on</div>
        <div className="kclock">{clock}</div>
      </header>

      <main className="ktickets">
        {feed?.tickets.length === 0 && <div className="empty">All clear</div>}
        {feed?.tickets.map((t) => {
          const called = t.courses.filter((c) => c.calledAt);
          const oldest = called.map((c) => c.calledAt!).sort()[0] ?? t.sentAt;
          const age = mins(oldest);
          const level = age >= RED_MIN ? 'red' : age >= AMBER_MIN ? 'amber' : '';
          return (
            <article key={t.orderId} className={`ticket ${level}`}>
              <div className="thead">
                <span className="ttable">{t.table}</span>
                <span className="tage">{age}m</span>
              </div>
              <div className="tserver muted small">{t.server}</div>
              {t.allergies?.length ? <div className="tallergy">ALLERGY: {t.allergies.join(', ')}</div> : null}
              {t.courses.map((c) => (
                <section key={c.course} className={`tcourse ${c.calledAt ? '' : 'held'}`}>
                  <div className="tcourse-head">
                    <span>{courseLabel(c.course)}</span>
                    {!c.calledAt && <span className="held-tag">Held</span>}
                  </div>
                  {c.items.map((i) => (
                    <div key={i.id} className={`titem ${i.voided ? 'void' : ''}`}>
                      <span className="tqty">{i.qty}</span>
                      <span>
                        {i.name}
                        {i.voided && <span className="void-tag">VOID</span>}
                        {i.seat ? <span className="tnote">Seat {i.seat}</span> : null}
                        {(i.mods ?? []).map((m) => <span key={m} className="tmod">+ {m}</span>)}
                        {i.allergens?.length ? <span className="tallergen">!! {i.allergens.join(', ')}</span> : null}
                        {i.note && <span className="tnote">{i.note}</span>}
                      </span>
                    </div>
                  ))}
                  {c.calledAt && c.items.some((i) => !i.voided) && (
                    <button className="btn bump" disabled={bumping === `${t.orderId}:${c.course}`} onClick={() => bump(t, c.course)}>
                      Done: {courseLabel(c.course)}
                    </button>
                  )}
                </section>
              ))}
            </article>
          );
        })}
      </main>

      <aside className="ktotals">
        <div className="side-head">Cook now</div>
        {feed?.cookNow.length === 0 && <div className="muted small">Nothing called</div>}
        {feed?.cookNow.map((x) => <div key={x.name} className="ktotal"><span className="kq">{x.qty}</span><span>{x.name}</span></div>)}
        <div className="side-head coming">Coming up</div>
        {feed?.comingUp.length === 0 && <div className="muted small">Nothing held</div>}
        {feed?.comingUp.map((x) => <div key={x.name} className="ktotal muted"><span className="kq">{x.qty}</span><span>{x.name}</span></div>)}
      </aside>
    </div>
  );
}
