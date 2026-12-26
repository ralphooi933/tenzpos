// Attack: the saved app after this browser is switched to a server. sw.js itself, against a stand-in browser.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildServiceWorker } from '../../../src/pwa/swPlugin';
import { leaveServiceWorker } from '../../../src/pwa/updates';

const ORIGIN = 'https://pos.example';
const store = new Map<string, Map<string, string>>();
const path = (r: string | { url: string }) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname;
const caches = {
  async open(name: string) {
    const e = store.get(name) ?? store.set(name, new Map()).get(name)!;
    return {
      put: async (k: string, r: Response) => void e.set(k, await r.text()),
      match: async (k: string) => (e.has(k) ? new Response(e.get(k)) : undefined),
    };
  },
  keys: async () => [...store.keys()],
  has: async (n: string) => store.has(n),
  delete: async (n: string) => store.delete(n),
};
let site = new Map([['/index.html', 'page 1'], ['/assets/app-1.js', 'app 1'], ['/assets/reports-1.js', 'reports 1']]);
const net = async (r: string | { url: string }) => {
  const b = site.get(path(r));
  return new Response(b ?? 'not found', { status: b === undefined ? 404 : 200 });
};

function worker() {
  const on = new Map<string, (e: unknown) => void>();
  const self = {
    location: new URL(`${ORIGIN}/sw.js`), skipWaiting: async () => undefined, clients: { claim: async () => undefined },
    addEventListener: (t: string, f: (e: unknown) => void) => on.set(t, f),
  };
  const code = buildServiceWorker(readFileSync('src/pwa/sw.js', 'utf8'), [...site.keys()], (f) => Buffer.from(site.get(f)!));
  new Function('self', 'caches', 'fetch', 'Request', code)(self, caches, net, class { constructor(readonly url: string) {} });
  const run = async (t: string) => {
    let p: Promise<unknown> = Promise.resolve();
    on.get(t)!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  };
  return {
    run,
    get: async (url: string, mode = 'cors') => {
      let p: Promise<Response> | null = null;
      on.get('fetch')!({ request: { url: ORIGIN + url, method: 'GET', mode }, respondWith: (x: Promise<Response>) => (p = x) });
      return p ? (await (p as Promise<Response>)) : null;
    },
  };
}

describe('after switching this browser to a server', () => {
  it('[S13] the open page still gets every file of its own version, and nothing saved comes back', async () => {
    const w = worker();
    await w.run('install');
    await w.run('activate');
    // A new version is on the site; this page was opened from the saved old one.
    site = new Map([['/index.html', 'page 2'], ['/assets/app-2.js', 'app 2'], ['/assets/reports-2.js', 'reports 2']]);
    expect(await (await w.get('/', 'navigate'))!.text()).toBe('page 1');
    const reg = { active: { scriptURL: `${ORIGIN}/sw.js` }, unregister: async () => true };
    let reloaded = false;
    let leftAtReload: string[] = [];
    const reload = () => {
      reloaded = true;
      leftAtReload = [...store.keys()];
    };
    const container = { controller: {}, getRegistrations: async () => [reg] };
    expect(await leaveServiceWorker(reload, container as never, caches as never)).toBe(true);
    // Unregistered, but a worker keeps answering a page it already controls until that page is reloaded. So the page is reloaded,
    // after the saved files are gone, and until then the worker makes no new caches.
    expect({ reloaded, leftAtReload }).toEqual({ reloaded: true, leftAtReload: [] });
    await w.get('/assets/reports-1.js');
    expect([...store.keys()]).toEqual([]);
  });
});
