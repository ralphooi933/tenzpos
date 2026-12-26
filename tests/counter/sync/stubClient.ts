import { createClient } from '@supabase/supabase-js';
import { createSupabaseTransport } from '../../../src/counter/sync/transport';

export const STUB_URL = 'https://stub.supabase.local';

let clients = 0;

/** A signed-in session held in memory, valid for an hour, so getSession needs no network. */
function sessionStorage(key: string, signedIn: boolean) {
  const store = new Map<string, string>();
  if (signedIn) {
    const now = Math.floor(Date.now() / 1000);
    store.set(
      key,
      JSON.stringify({
        access_token: 'a.b.c',
        refresh_token: 'r',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: now + 3600,
        user: { id: 'u1', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' },
      }),
    );
  }
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
}

export type FetchStub = (url: string, init?: RequestInit) => Promise<Response>;

/** A real supabase-js client whose fetch is the stub (no network), and a transport on it. */
export function stubTransport(fetch: FetchStub, signedIn = true, timeoutMs?: number) {
  const calls: string[] = [];
  // One storage key per client: GoTrue warns about two clients sharing one.
  const storageKey = `test-auth-${++clients}`;
  const client = createClient(STUB_URL, 'anon-key', {
    global: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push(url);
        return fetch(url, init);
      }) as typeof globalThis.fetch,
    },
    auth: {
      storage: sessionStorage(storageKey, signedIn),
      storageKey,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return { t: createSupabaseTransport(client, { timeoutMs }), calls, client };
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
