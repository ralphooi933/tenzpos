// sw.js run against a stand-in browser: caches, a server that can be redeployed or cut off, and install/activate/fetch events.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildServiceWorker } from '../../src/pwa/swPlugin';

const ORIGIN = 'https://pos.example';
const template = readFileSync('src/pwa/sw.js', 'utf8');

/** The deployed site: path to body. */
let server: Map<string, string>;
let online: boolean;
let asked: string[];
let store: Map<string, Map<string, string>>;

const path = (r: string | { url: string }) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname;

const caches = {
  async open(name: string) {
    const entries = store.get(name) ?? store.set(name, new Map()).get(name)!;
    return {
      put: async (key: string, res: Response) => void entries.set(key, await res.text()),
      match: async (key: string) => (entries.has(key) ? new Response(entries.get(key)) : undefined),
    };
  },
  keys: async () => [...store.keys()],
  has: async (name: string) => store.has(name),
  delete: async (name: string) => store.delete(name),
};

class Req {
  constructor(readonly url: string, readonly init: { cache?: string } = {}) {}
}

async function fakeFetch(r: Req | { url: string }): Promise<Response> {
  if (!online) throw new TypeError('offline');
  asked.push(path(r));
  const body = server.get(path(r));
  return new Response(body ?? 'not found', { status: body === undefined ? 404 : 200 });
}

function worker(files: string[]) {
  const listeners = new Map<string, (e: unknown) => void>();
  const calls = { skipWaiting: 0 };
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, run: (e: unknown) => void) => listeners.set(type, run),
    skipWaiting: async () => void calls.skipWaiting++,
    clients: { claim: async () => undefined },
  };
  const code = buildServiceWorker(template, files, (f) => Buffer.from(server.get(f) ?? ''));
  new Function('self', 'caches', 'fetch', 'Request', code)(self, caches, fakeFetch, Req);
  const run = async (type: string, extra: object = {}) => {
    let waited: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...extra, waitUntil: (p: Promise<unknown>) => (waited = p) });
    await waited;
  };
  return {
    calls,
    install: () => run('install'),
    activate: () => run('activate'),
    async message(type: string): Promise<{ version: string; serving: string }> {
      let answer!: { version: string; serving: string };
      await run('message', { data: { type }, ports: [{ postMessage: (a: typeof answer) => (answer = a) }] });
      return answer;
    },
    /** Null when the worker leaves the request to the browser. */
    async get(url: string, o: { mode?: string; method?: string } = {}): Promise<string | null> {
      let answer: Promise<Response> | null = null;
      const request = { url: new URL(url, ORIGIN).href, method: o.method ?? 'GET', mode: o.mode ?? 'cors' };
      listeners.get('fetch')!({ request, respondWith: (p: Promise<Response>) => (answer = p) });
      return answer === null ? null : (await (answer as Promise<Response>)).text();
    },
  };
}

const FILES = ['/index.html', '/assets/app.js', '/assets/pglite.wasm'];
const page = (w: ReturnType<typeof worker>, url = '/') => w.get(url, { mode: 'navigate' });

function deploy(version: number) {
  server = new Map([
    ['/index.html', `page ${version}`],
    ['/assets/app.js', `app ${version}`],
    ['/assets/pglite.wasm', `wasm ${version}`],
  ]);
}

/** A first visit: version 1 saved and in use. */
async function installed() {
  deploy(1);
  const w = worker(FILES);
  await w.install();
  await w.activate();
  return w;
}

beforeEach(() => {
  store = new Map();
  online = true;
  asked = [];
});

describe('service worker', () => {
  it('opens the whole app with no internet', async () => {
    const w = await installed();
    online = false;
    expect(await page(w)).toBe('page 1');
    expect(await page(w, '/index.html?x=1')).toBe('page 1');
    expect(await w.get('/assets/app.js')).toBe('app 1');
    expect(await w.get('/assets/pglite.wasm')).toBe('wasm 1');
  });

  it('never touches server calls, other sites, writes or other pages, and stores nothing while running', async () => {
    const w = await installed();
    const before = JSON.stringify([...store].map(([k, v]) => [k, [...v]]));
    expect(await w.get('https://abc.supabase.co/rest/v1/sales')).toBeNull();
    expect(await w.get('/rest/v1/rpc/sync')).toBeNull();
    expect(await w.get('/assets/app.js', { method: 'POST' })).toBeNull();
    expect(await w.get('/site/index.html', { mode: 'navigate' })).toBeNull();
    expect(await w.get('/backoffice.html', { mode: 'navigate' })).toBeNull();
    expect(await w.get('/order.html?t=1', { mode: 'navigate' })).toBeNull();
    server.set('/assets/other.js', 'other');
    expect(await w.get('/assets/other.js')).toBe('other');
    expect(JSON.stringify([...store].map(([k, v]) => [k, [...v]]))).toBe(before);
  });

  it('keeps the text reader only once it has been used, and then has it with no internet', async () => {
    const w = await installed();
    server.set('/ocr/worker.min.js', 'reader');
    expect(asked).not.toContain('/ocr/worker.min.js');
    expect(await w.get('/ocr/worker.min.js')).toBe('reader');
    online = false;
    expect(await w.get('/ocr/worker.min.js')).toBe('reader');
  });

  it('keeps the old version, page and files together, until Update now; then never serves the old page again', async () => {
    const old = await installed();
    deploy(2);
    const next = worker(FILES);
    await next.install();
    // Waiting: the running worker still serves version 1, although the server now has 2.
    expect(await page(old)).toBe('page 1');
    expect(await old.get('/assets/app.js')).toBe('app 1');
    expect(await next.message('APPLY')).toMatchObject({ serving: expect.any(String) });
    expect(next.calls.skipWaiting).toBe(1);
    await next.activate();
    expect(await page(next)).toBe('page 2');
    expect(await next.get('/assets/app.js')).toBe('app 2');
    // Even the old worker, were it still alive, can no longer serve the old page from the saved files.
    expect(await page(old)).toBe('page 2');
    online = false;
    expect(await page(next)).toBe('page 2');
    expect([...store.keys()].filter((k) => k.startsWith('tenzpos-app-'))).toHaveLength(1);
  });

  it('still waits for Update now when the browser activates the new worker after the app was closed', async () => {
    await installed();
    deploy(2);
    const next = worker(FILES);
    await next.install();
    await next.activate(); // no tab was open
    expect(await page(next)).toBe('page 1');
    const status = await next.message('STATUS');
    expect(status.serving).not.toBe(status.version);
    await next.message('APPLY');
    expect(await page(next)).toBe('page 2');
  });

  it('saves every file, asking the server and not the browser’s own cache', async () => {
    deploy(1);
    await worker(FILES).install();
    expect(asked).toEqual(FILES);
    expect(template).toContain("new Request(file, { cache: 'reload' })");
  });

  it('gives up on a half download and leaves the version in use alone', async () => {
    const old = await installed();
    deploy(2);
    server.delete('/assets/pglite.wasm');
    const next = worker(FILES);
    await expect(next.install()).rejects.toThrow('/assets/pglite.wasm');
    expect([...store.keys()].filter((k) => k.startsWith('tenzpos-app-'))).toHaveLength(1);
    online = false;
    expect(await page(old)).toBe('page 1');
    expect(await old.get('/assets/pglite.wasm')).toBe('wasm 1');
  });
});
