'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { API_URL, rupees, type Order } from '@/lib/api';

/** The ops panel: flagged orders, shops and riders. It opens with OPS_API_KEY, which stays in this tab only. */

interface Summary {
  orders: number;
  delivered: number;
  cancelled: number;
  running: number;
  sales: number;
  areas: string[];
  categories: { id: string; name: string }[];
}
interface Shop {
  id: string;
  name: string;
  area: string;
  owner_contact: string;
  verified_status: 'pending' | 'verified' | 'suspended';
  commission_rate: number;
}
interface Rider {
  id: string;
  name: string;
  phone: string;
  vehicle: string;
  app_access: boolean;
  is_online: boolean;
  current_order_type: string;
}
interface Data {
  summary: Summary;
  review: Order[];
  shops: Shop[];
  riders: Rider[];
}

const KEY = 'marketplace.ops.key';

export default function OpsPage() {
  const [key, setKey] = useState('');
  const [typed, setTyped] = useState('');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const call = useCallback(async <T,>(k: string, path: string, method = 'GET', body?: unknown): Promise<T> => {
    const res = await fetch(`${API_URL}/api/ops${path}`, {
      method,
      headers: { 'x-ops-key': k, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const answer = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(answer.error ?? `Request failed (${res.status})`);
    return answer as T;
  }, []);

  const load = useCallback(
    async (k: string) => {
      const [summary, review, shops, riders] = await Promise.all([
        call<Summary>(k, '/summary'), call<Order[]>(k, '/orders/review'), call<Shop[]>(k, '/stores'), call<Rider[]>(k, '/riders'),
      ]);
      setData({ summary, review, shops, riders });
    },
    [call],
  );

  const open = useCallback(
    async (k: string) => {
      try {
        await load(k);
        sessionStorage.setItem(KEY, k);
        setKey(k);
        setError('');
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [load],
  );

  useEffect(() => {
    const saved = sessionStorage.getItem(KEY);
    if (saved) void open(saved);
  }, [open]);

  useEffect(() => {
    if (!key) return;
    const timer = setInterval(() => load(key).catch((e) => setError(e.message)), 10_000);
    return () => clearInterval(timer);
  }, [key, load]);

  async function change(path: string, method: string, body: unknown) {
    setError('');
    try {
      await call(key, path, method, body);
      await load(key);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  async function add(e: FormEvent<HTMLFormElement>, path: string) {
    e.preventDefault();
    const form = e.currentTarget;
    if (await change(path, 'POST', Object.fromEntries(new FormData(form)))) form.reset();
  }

  if (!data)
    return (
      <main className="center-msg">
        <form className="modal" onSubmit={(e) => { e.preventDefault(); void open(typed); }}>
          <h1>Ops panel</h1>
          <label>Ops key<input type="password" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus /></label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn primary" disabled={!typed}>Open</button>
        </form>
      </main>
    );

  const { summary: s, review, shops, riders } = data;
  const areas = <select name="area" required defaultValue=""><option value="" disabled>Area</option>{s.areas.map((a) => <option key={a}>{a}</option>)}</select>;
  return (
    <div className="dash">
      <header className="dash-head">
        <div className="head-shop">
          <span className="logo small">Local <em>Marketplace</em></span>
          <span className="signboard">Ops</span>
        </div>
        <div className="head-actions">
          <button className="btn link" onClick={() => { sessionStorage.removeItem(KEY); setKey(''); setData(null); }}>Log out</button>
        </div>
      </header>
      <main className="dash-main ops">
        {error && <p className="banner-error error" role="alert">{error}</p>}
        <p className="ops-today">Today: <b>{s.orders}</b> orders, <b>{s.delivered}</b> delivered, <b>{s.cancelled}</b> cancelled, <b>{rupees(s.sales)}</b> in sales. <b>{s.running}</b> running now.</p>

        <section>
          <h2>Orders that need you</h2>
          {!review.length && <p className="lane-empty">Nothing is stuck.</p>}
          {review.map((o) => (
            <article className="ocard" key={o.id}>
              <div className="obody">
                <header><b>{o.code}</b><span>{o.status.replace(/_/g, ' ')}, {rupees(o.total)}</span></header>
                <p className="warn">{o.review_reason ?? 'No rider found yet'}</p>
              </div>
              <div className="actions">
                {o.status === 'store_confirmed' && <button className="btn ghost" onClick={() => change(`/orders/${o.id}/resolve`, 'POST', { action: 'redispatch' })}>Find a new rider</button>}
                {['picked_up', 'on_the_way'].includes(o.status) && <button className="btn ghost" onClick={() => change(`/orders/${o.id}/resolve`, 'POST', { action: 'mark_delivered' })}>It was delivered</button>}
                {o.needs_review && <button className="btn ghost" onClick={() => change(`/orders/${o.id}/resolve`, 'POST', { action: 'clear_flag' })}>Solved, continue</button>}
                {!['delivered', 'cancelled'].includes(o.status) && (
                  <button className="btn ghost danger" onClick={() => confirm(`Cancel ${o.code} and refund the customer?`) && change(`/orders/${o.id}/resolve`, 'POST', { action: 'cancel' })}>Cancel and refund</button>
                )}
              </div>
            </article>
          ))}
        </section>

        <section>
          <h2>Shops</h2>
          <table className="ptable">
            <thead><tr><th>Shop</th><th>Owner</th><th>Commission</th><th>Status</th><th /></tr></thead>
            <tbody>
              {shops.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}<small>{x.area}</small></td>
                  <td>{x.owner_contact}</td>
                  <td>{Math.round(x.commission_rate * 100)}%</td>
                  <td><span className={`tag ${x.verified_status === 'verified' ? 'ok' : x.verified_status === 'suspended' ? 's-cancelled' : ''}`}>{x.verified_status}</span></td>
                  <td>
                    {x.verified_status === 'verified'
                      ? <button className="btn link danger" onClick={() => change(`/stores/${x.id}`, 'PATCH', { verified_status: 'suspended' })}>Suspend</button>
                      : <button className="btn link" onClick={() => change(`/stores/${x.id}`, 'PATCH', { verified_status: 'verified' })}>Verify</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <form className="ops-add" onSubmit={(e) => add(e, '/stores')}>
            <input name="name" placeholder="Shop name" aria-label="Shop name" required minLength={2} />
            <input name="address" placeholder="Address" aria-label="Address" required minLength={5} />
            {areas}
            <select name="category" aria-label="Category">{s.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            <input name="owner_contact" placeholder="Owner's mobile" aria-label="Owner's mobile" required pattern="[6-9][0-9]{9}" />
            <button className="btn primary">Add shop</button>
          </form>
        </section>

        <section>
          <h2>Riders</h2>
          <table className="ptable">
            <thead><tr><th>Rider</th><th>Mobile</th><th>Now</th><th /></tr></thead>
            <tbody>
              {riders.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}<small>{r.vehicle}</small></td>
                  <td>{r.phone}</td>
                  <td>{!r.app_access ? 'Blocked' : r.current_order_type !== 'idle' ? 'On a delivery' : r.is_online ? 'Online' : 'Offline'}</td>
                  <td><button className={`btn link ${r.app_access ? 'danger' : ''}`} onClick={() => change(`/riders/${r.id}`, 'PATCH', { app_access: !r.app_access })}>{r.app_access ? 'Block' : 'Allow'}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <form className="ops-add" onSubmit={(e) => add(e, '/riders')}>
            <input name="name" placeholder="Rider's name" aria-label="Rider's name" required minLength={2} />
            <input name="phone" placeholder="Mobile" aria-label="Rider's mobile" required pattern="[6-9][0-9]{9}" />
            <input name="vehicle" placeholder="Vehicle and number" aria-label="Vehicle and number" required minLength={2} />
            {areas}
            <button className="btn primary">Add rider</button>
          </form>
        </section>
      </main>
    </div>
  );
}
