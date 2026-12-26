// Can this browser hold a whole shop? Asked before "On this computer (free)" is offered. No on-device server code is loaded here.

/** A laptop or desktop browser (Windows, Mac, Chromebook, Linux). Phones and tablets use the Android app instead. */
export function isDesktopBrowser(nav: { userAgent: string; maxTouchPoints?: number } = navigator): boolean {
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent)) return false;
  // An iPad asks for desktop pages and calls itself a Mac; a real Mac has no touch screen.
  return !(/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1);
}

export interface BrowserEnv {
  secure: boolean;
  /** Throws where WebAssembly is missing, or blocked by the page's security rules. */
  compileWasm: () => void;
  /** Rejects where the browser will not keep a database (some private windows). */
  openDatabase: () => Promise<void>;
  locks: boolean;
}

/** The smallest valid WebAssembly module: its magic number and version. */
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

const realEnv = (): BrowserEnv => ({
  secure: window.isSecureContext !== false,
  compileWasm: () => void new WebAssembly.Module(EMPTY_WASM),
  openDatabase: () =>
    new Promise((resolve, reject) => {
      const r = indexedDB.open('tenzpos-check', 1);
      r.onsuccess = () => {
        r.result.close();
        indexedDB.deleteDatabase('tenzpos-check');
        resolve();
      };
      r.onerror = () => reject(r.error);
    }),
  locks: !!navigator.locks,
});

const OLD = 'This browser is too old to hold your shop. Update it, or use the newest Google Chrome or Microsoft Edge.';

/** Why this browser cannot hold a shop, in plain words, or null when it can. */
export async function browserProblem(env: BrowserEnv = realEnv()): Promise<string | null> {
  if (!env.secure) return 'This page is not secure, so TenzPOS cannot keep a shop here. Open it from its https:// address.';
  try {
    env.compileWasm();
  } catch {
    return OLD;
  }
  if (!env.locks) return OLD;
  try {
    await env.openDatabase();
  } catch {
    return 'This browser will not save data here. If this is a private or incognito window, close it and open TenzPOS in a normal window.';
  }
  return null;
}
