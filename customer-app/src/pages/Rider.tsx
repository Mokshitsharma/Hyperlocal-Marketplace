import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { API_URL, rupees } from '../lib/api';

/** The rider app at /rider: its own login, its own token, made for one hand on a phone. */

interface Offer {
  id: string;
  code: string;
  store: { name: string; area: string };
  drop_area: string;
  items: number;
  ready: boolean;
  to_store_km: number;
  trip_km: number;
  collect_cash: number;
}
interface Place {
  address: string;
  phone: string;
  lat: number;
  lng: number;
}
interface Job extends Offer {
  status: 'store_confirmed' | 'picked_up' | 'on_the_way';
  needs_review: boolean;
  item_list: string[];
  pickup: Place;
  drop: Place & { name: string };
}
interface State {
  rider: { name: string; vehicle: string; is_online: boolean };
  job: Job | null;
  offers: Offer[];
  today: { deliveries: number; cash: number };
}

const KEY = 'marketplace.rider.token';
const POLL_MS = 4000;
const GPS_MS = 8000;

class HttpError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${localStorage.getItem(KEY) ?? ''}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new HttpError('No connection. Trying again…', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(data.error ?? 'Something went wrong', res.status);
  return data as T;
}

const position = () =>
  new Promise<{ lat: number; lng: number } | undefined>((done) => {
    if (!navigator.geolocation) return done(undefined);
    navigator.geolocation.getCurrentPosition((p) => done({ lat: p.coords.latitude, lng: p.coords.longitude }), () => done(undefined), {
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: 10_000,
    });
  });

export default function Rider() {
  const [loggedIn, setLoggedIn] = useState(() => !!localStorage.getItem(KEY));
  return (
    <div className="app rider-app">
      {loggedIn ? (
        <Work
          onLogout={() => {
            localStorage.removeItem(KEY);
            setLoggedIn(false);
          }}
        />
      ) : (
        <RiderLogin onDone={() => setLoggedIn(true)} />
      )}
    </div>
  );
}

function RiderLogin({ onDone }: { onDone: () => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<{ length: number; demo_otp?: string } | null>(null);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      if (!sent) return setSent(await call('/auth/otp/send', { phone, role: 'rider' }));
      const { token } = await call<{ token: string }>('/auth/otp/verify', { phone, code, role: 'rider' });
      localStorage.setItem(KEY, token);
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <main className="login">
      <div className="login-brand">
        <span className="logo">Local <em>Marketplace</em></span>
        <p>Rider app</p>
      </div>
      <form className="login-card" onSubmit={submit}>
        <label htmlFor="phone">Mobile number</label>
        <div className="phone-input">
          <span>+91</span>
          <input id="phone" inputMode="numeric" maxLength={10} value={phone} disabled={!!sent} onChange={(e) => setPhone(e.target.value.replace(/\D/g, ''))} />
        </div>
        {sent && (
          <>
            <label htmlFor="otp">OTP</label>
            <input id="otp" className="otp" inputMode="numeric" autoComplete="one-time-code" maxLength={sent.length} value={code} autoFocus onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
            {sent.demo_otp && <p className="demo-note">Demo build: the OTP is always <b>{sent.demo_otp}</b>.</p>}
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="cta" disabled={sent ? code.length !== sent.length : phone.length !== 10}>{sent ? 'Log in' : 'Get OTP'}</button>
      </form>
    </main>
  );
}

function Work({ onLogout }: { onLogout: () => void }) {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [gps, setGps] = useState(true);
  const seen = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const next = await call<State>('/rider/state');
      if (next.offers.length > seen.current) navigator.vibrate?.(300);
      seen.current = next.offers.length;
      setState(next);
      setError((old) => (old.startsWith('No connection') ? '' : old));
    } catch (e) {
      if ((e as HttpError).status === 401) onLogout();
      else setError((e as Error).message);
    }
  }, [onLogout]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const online = !!state?.rider.is_online;
  useEffect(() => {
    if (!online) return;
    const send = async () => {
      const p = await position();
      setGps(!!p);
      if (p) await call('/rider/location', p).catch(() => {});
    };
    void send();
    const timer = setInterval(send, GPS_MS);
    // Keep the screen on, because browsers stop sending the position when it goes dark
    let lock: { release(): Promise<void> } | undefined;
    navigator.wakeLock?.request('screen').then((l) => (lock = l), () => {});
    return () => {
      clearInterval(timer);
      void lock?.release();
    };
  }, [online]);

  async function act(path: string, body: unknown = {}) {
    setBusy(true);
    setError('');
    try {
      await call(`/rider${path}`, body);
    } catch (e) {
      setError((e as Error).message);
    }
    await refresh();
    setBusy(false);
  }

  if (!state) return <main className="page"><p className="muted">{error || 'Loading…'}</p></main>;
  const { rider, job, offers, today } = state;
  return (
    <main className="page">
      <header className="rider-head">
        <div>
          <h1>{rider.name}</h1>
          <p className="muted">{rider.vehicle}</p>
        </div>
        <button className={`rider-switch ${online ? 'on' : ''}`} role="switch" aria-checked={online} disabled={busy} onClick={async () => act('/online', { online: !online, place: online ? undefined : await position() })}>
          {online ? 'Online' : 'Offline'}
        </button>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {online && !gps && <p className="demo-note">Allow location, so customers can follow the delivery.</p>}

      {job ? (
        <CurrentJob key={job.id} job={job} busy={busy} act={act} />
      ) : online ? (
        <section>
          <h2>{offers.length ? 'New jobs' : 'Waiting for a job'}</h2>
          {!offers.length && <p className="muted">Stay near the shops. New jobs appear here by themselves.</p>}
          {offers.map((o) => (
            <article className="rider-card" key={o.id}>
              <h3>{o.store.name}, {o.store.area}</h3>
              <p>to {o.drop_area}</p>
              <p className="muted">{o.to_store_km} km to the shop, then {o.trip_km} km. {o.items} {o.items === 1 ? 'item' : 'items'}{o.ready ? ', ready' : ''}.</p>
              {o.collect_cash > 0 && <p><b>Collect {rupees(o.collect_cash)} in cash</b></p>}
              <button className="cta" disabled={busy} onClick={() => act(`/jobs/${o.id}/accept`)}>Accept</button>
            </article>
          ))}
        </section>
      ) : (
        <section><h2>You are offline</h2><p className="muted">Go online to get jobs.</p></section>
      )}

      <footer className="rider-foot">
        <span>Today: <b>{today.deliveries}</b> {today.deliveries === 1 ? 'delivery' : 'deliveries'}, <b>{rupees(today.cash)}</b> cash</span>
        {!job && <button className="linkbtn" onClick={async () => { if (online) await act('/online', { online: false }); onLogout(); }}>Log out</button>}
      </footer>
    </main>
  );
}

function CurrentJob({ job, busy, act }: { job: Job; busy: boolean; act: (path: string, body?: unknown) => Promise<void> }) {
  const collecting = job.status === 'store_confirmed';
  const place = collecting ? job.pickup : job.drop;
  const [asked, setAsked] = useState(false);
  const [note, setNote] = useState('');
  return (
    <section className="rider-card">
      <p className="muted">{job.code}, step {collecting ? 1 : 2} of 2</p>
      <h2>{collecting ? `Collect from ${job.store.name}` : `Deliver to ${job.drop.name || 'the customer'}`}</h2>
      <p>{place.address}</p>
      <div className="rider-links">
        <a href={`https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lng}&travelmode=two-wheeler`} target="_blank" rel="noreferrer">Directions</a>
        <a href={`tel:+91${place.phone}`}>Call</a>
      </div>
      <ul>{job.item_list.map((i) => <li key={i}>{i}</li>)}</ul>
      {!collecting && job.collect_cash > 0 && <p className="rider-cash">Collect {rupees(job.collect_cash)} in cash</p>}
      {job.needs_review && <p className="demo-note">Our team knows about the problem and will call you.</p>}
      {collecting ? (
        <button className="cta" disabled={busy || !job.ready} onClick={() => act('/job/picked_up')}>{job.ready ? 'I have the goods' : 'The shop is packing…'}</button>
      ) : (
        <button className="cta" disabled={busy} onClick={() => act('/job/delivered')}>{job.collect_cash > 0 ? 'Delivered, cash received' : 'Delivered'}</button>
      )}
      {collecting && <button className="linkbtn" disabled={busy} onClick={() => act('/job/give_back')}>Give this job back</button>}
      {!asked ? (
        <button className="linkbtn" onClick={() => setAsked(true)}>Report a problem</button>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void act('/job/problem', { note }).then(() => setAsked(false)); }}>
          <label htmlFor="note">What happened?</label>
          <input id="note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} autoFocus />
          <button className="cta" disabled={busy || note.trim().length < 3}>Send to our team</button>
        </form>
      )}
    </section>
  );
}
