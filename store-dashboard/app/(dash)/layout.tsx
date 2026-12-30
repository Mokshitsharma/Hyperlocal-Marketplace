'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, closeSocket, getToken, setToken, type Store } from '@/lib/api';
import { StoreCtx } from '@/lib/storeContext';

// Same 24px stroke icon style as the customer app's bottom nav.
const NAV = [
  {
    href: '/orders',
    label: 'Orders',
    icon: <><path d="M6 4h12a1 1 0 0 1 1 1v15l-3-2-2.5 2L12 18l-1.5 2L8 18l-3 2V5a1 1 0 0 1 1-1z" /><path d="M9 9h6M9 13h4" /></>,
  },
  {
    href: '/products',
    label: 'Products',
    icon: <><path d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5z" /><path d="m4 8.5 8 4.5 8-4.5M12 13v7" /></>,
  },
  {
    href: '/earnings',
    label: 'Earnings',
    icon: <><path d="M7 5h10M7 9h10M9.5 5c3.5 0 5 1.6 5 4s-1.5 4-5 4H8l7 6" /></>,
  },
];

export default function DashLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [store, setStore] = useState<Store | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!getToken()) return router.replace('/login');
    api<Store>('/store/me')
      .then(setStore)
      .catch((e) => {
        if (e.status === 401) {
          setToken(null);
          router.replace('/login');
        } else setError(e.message);
      });
  }, [router]);

  async function toggleOpen() {
    if (!store) return;
    setStore(await api<Store>('/store/me', { method: 'PATCH', body: { is_open: !store.is_open } }));
  }

  if (error) return <main className="center-msg"><p className="error">{error}</p></main>;
  if (!store) return <main className="center-msg"><p>Loading your shop…</p></main>;

  return (
    <StoreCtx.Provider value={{ store, setStore }}>
      <div className="dash">
        <header className="dash-head">
          <div className="head-shop">
            <span className="logo small">Local <em>Marketplace</em></span>
            <span className="signboard">{store.name}</span>
          </div>
          <nav aria-label="Dashboard">
            {NAV.map((n) => {
              const on = path.startsWith(n.href);
              return (
                <Link key={n.href} href={n.href} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined}>
                  <span className="ico" aria-hidden>
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      {n.icon}
                    </svg>
                  </span>
                  {n.label}
                </Link>
              );
            })}
          </nav>
          <div className="head-actions">
            <button
              className={`open-toggle ${store.is_open ? 'is-open' : ''}`}
              role="switch"
              aria-checked={store.is_open}
              onClick={toggleOpen}
            >
              <span className="knob" aria-hidden />
              {store.is_open ? 'Taking orders' : 'Shop closed'}
            </button>
            <button
              className="btn link"
              onClick={() => {
                setToken(null);
                closeSocket();
                router.replace('/login');
              }}
            >
              Log out
            </button>
          </div>
        </header>
        <main className="dash-main">{children}</main>
      </div>
    </StoreCtx.Provider>
  );
}
