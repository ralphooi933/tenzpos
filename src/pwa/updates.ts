// The page's side of the service worker (sw.js): install it, notice a new version, and apply it only when asked.

export interface UpdateState {
  /** A newer version is saved on this computer and waits for "Update now". */
  available: boolean;
  /** The app is saved on this computer and opens without internet. */
  offlineReady: boolean;
}

let state: UpdateState = { available: false, offlineReady: false };
const listeners = new Set<() => void>();
let registration: ServiceWorkerRegistration | null = null;

function set(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export const updateState = (): UpdateState => state;
export function subscribeUpdates(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

interface Answer {
  version: string;
  serving: string;
}

/** Sends a message to a worker and waits for its answer (null when none comes). */
function ask(worker: ServiceWorker, type: 'STATUS' | 'APPLY', ms = 5000): Promise<Answer | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), ms);
    channel.port1.onmessage = (e: MessageEvent<Answer>) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(e.data);
    };
    worker.postMessage({ type }, [channel.port2]);
  });
}

async function check(reg: ServiceWorkerRegistration, controlled: boolean): Promise<void> {
  if (reg.waiting && controlled) set({ available: true });
  if (!reg.active) return;
  set({ offlineReady: true });
  const answer = await ask(reg.active, 'STATUS');
  if (answer && answer.serving !== answer.version) set({ available: true });
}

const CHECK_EVERY = 3 * 60 * 60_000;

export async function startUpdates(container: ServiceWorkerContainer | undefined = navigator.serviceWorker): Promise<void> {
  if (!container) return;
  try {
    const reg = await container.register('/sw.js', { scope: '/' });
    registration = reg;
    const watch = (worker: ServiceWorker | null): void => {
      worker?.addEventListener('statechange', () => void check(reg, !!container.controller));
    };
    watch(reg.installing);
    reg.addEventListener('updatefound', () => watch(reg.installing));
    await check(reg, !!container.controller);
    const look = (): void => void reg.update().catch(() => undefined);
    setInterval(look, CHECK_EVERY);
    window.addEventListener('online', look);
  } catch (e) {
    // The app still works; it just needs the internet to open.
    console.warn('could not save the app for offline use', e);
  }
}

/** "Update now": moves to the new version and opens the app again. */
export async function applyUpdate(
  reload: () => void = () => window.location.reload(),
  container: ServiceWorkerContainer | undefined = navigator.serviceWorker,
): Promise<void> {
  const reg = registration;
  const worker = reg?.waiting ?? reg?.active;
  if (!worker || !container) return reload();
  const takingOver = reg?.waiting
    ? new Promise<void>((resolve) => {
        container.addEventListener('controllerchange', () => resolve(), { once: true });
        setTimeout(resolve, 4000);
      })
    : Promise.resolve();
  await ask(worker, 'APPLY');
  await takingOver;
  reload();
}

/**
 * A tablet or server use of this browser: no saved app may stand between it and the server. Resolves once the worker is
 * unregistered and its files are gone; true when there was a worker.
 */
export async function removeServiceWorker(
  container: ServiceWorkerContainer | undefined = navigator.serviceWorker,
  store: CacheStorage | undefined = globalThis.caches,
): Promise<boolean> {
  if (!container) return false;
  let had = false;
  try {
    for (const reg of await container.getRegistrations()) {
      const url = (reg.active ?? reg.waiting ?? reg.installing)?.scriptURL ?? '';
      if (url.endsWith('/sw.js')) {
        had = true;
        await reg.unregister();
      }
    }
    for (const name of (await store?.keys()) ?? []) if (name.startsWith('tenzpos-')) await store!.delete(name);
  } catch (e) {
    console.warn('could not remove the saved app', e);
  }
  return had;
}

/**
 * Removing the worker does not take it off a page it already answers, so that page is opened again once. True when it is
 * reloading, and nothing else should start. Not without internet: the saved copy is then all there is to open.
 */
export async function leaveServiceWorker(
  reload: () => void = () => window.location.reload(),
  container: ServiceWorkerContainer | undefined = navigator.serviceWorker,
  store: CacheStorage | undefined = globalThis.caches,
): Promise<boolean> {
  const controlled = !!container?.controller;
  if (!(await removeServiceWorker(container, store)) || !controlled || navigator.onLine === false) return false;
  reload();
  return true;
}

/** Tests start from nothing. */
export function resetUpdates(): void {
  state = { available: false, offlineReady: false };
  registration = null;
  listeners.clear();
}
