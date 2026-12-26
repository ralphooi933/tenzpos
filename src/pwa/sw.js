/*
 * The service worker of the computer version: it keeps the whole app (and the on-device server's files) so it opens with no
 * internet. Built into dist/sw.js by src/pwa/swPlugin.ts, which fills in the version and the file list.
 *
 * A new version never takes over by itself. The app's files are served from one "pinned" version, page and assets together, and
 * the pin moves only when the owner taps "Update now" (the APPLY message).
 *
 * Only the files in the list are ever answered or stored. Everything else, API calls above all, goes straight to the network.
 */
const VERSION = '__VERSION__';
const FILES = __FILES__;

const PREFIX = 'tenzpos-app-';
const OWN = PREFIX + VERSION;
const META = 'tenzpos-sw-meta';
const PIN = '/__tenzpos_pinned';
const SHELL = '/index.html';
const WANTED = new Set(FILES);
// The text reader is large and only some shops use it: kept the first time it is used, not with every install. The name
// carries the reader's version (tesseract.js), so change it when that package changes.
const OCR = 'tenzpos-ocr-7.0.0';

async function pinned() {
  // Never made by looking: a removed worker still answers the page it had, and must not leave caches behind.
  if (!(await caches.has(META))) return null;
  const hit = await (await caches.open(META)).match(PIN);
  return hit ? hit.text() : null;
}

async function pin(version) {
  await (await caches.open(META)).put(PIN, new Response(version));
}

/** Keeps the version in use and this worker's own; everything older goes. */
async function cleanUp() {
  const keep = new Set([OWN, PREFIX + (await pinned())]);
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && !keep.has(name)) await caches.delete(name);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(OWN);
      try {
        for (const file of FILES) {
          // 'reload' skips the browser's own cache, which could hand back the last version's page.
          const res = await fetch(new Request(file, { cache: 'reload' }));
          if (!res.ok) throw new Error(`Could not save ${file}`);
          await cache.put(file, res);
        }
      } catch (e) {
        // Half a version is never used: the one before stays.
        if ((await pinned()) !== VERSION) await caches.delete(OWN);
        throw e;
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const current = await pinned();
      if (!current || !(await caches.has(PREFIX + current))) await pin(VERSION);
      await cleanUp();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  const reply = (answer) => event.ports[0] && event.ports[0].postMessage(answer);
  if (type === 'STATUS') {
    event.waitUntil(pinned().then((serving) => reply({ version: VERSION, serving: serving || VERSION })));
  } else if (type === 'APPLY') {
    event.waitUntil(
      (async () => {
        await pin(VERSION);
        await cleanUp();
        await self.skipWaiting();
        reply({ version: VERSION, serving: VERSION });
      })(),
    );
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/ocr/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(OCR);
        const hit = await cache.match(url.pathname, { ignoreVary: true });
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) await cache.put(url.pathname, res.clone());
        return res;
      })(),
    );
    return;
  }
  // The page itself, however it was asked for ("/", "/index.html", with or without a query).
  const isShell = request.mode === 'navigate' && (url.pathname === '/' || url.pathname === SHELL);
  const file = isShell ? SHELL : url.pathname;
  if (!isShell && (request.mode === 'navigate' || !(WANTED.has(file) || file.startsWith('/assets/')))) return;
  event.respondWith(
    (async () => {
      const name = PREFIX + ((await pinned()) || VERSION);
      if (!(await caches.has(name))) return fetch(request);
      const cache = await caches.open(name);
      const hit = await cache.match(file, { ignoreVary: true });
      return hit || fetch(request);
    })(),
  );
});
