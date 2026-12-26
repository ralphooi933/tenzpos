import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { restApi } from './api';
import { messageFor } from './messages';
import { OrderApp } from './OrderApp';
import './order.css';

// The customer's page (order.html#<table code>). It imports nothing of the back office or the counter.
const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '';
const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? '';
const root = createRoot(document.getElementById('root')!);

// The code is after "#", so it is not sent to the web server or kept in its logs.
const show = () => {
  const token = window.location.hash.slice(1);
  root.render(
    <StrictMode>
      {url && anonKey && /^[0-9a-f]{32}$/.test(token) ? (
        <OrderApp key={token} api={restApi(url, anonKey)} token={token} />
      ) : (
        <main className="page">
          <h1>Ordering</h1>
          <p role="alert" className="notice">
            {url && anonKey ? 'This link is not complete. Scan the QR code on your table again.' : messageFor('unavailable')}
          </p>
        </main>
      )}
    </StrictMode>,
  );
};
window.addEventListener('hashchange', show);
show();
