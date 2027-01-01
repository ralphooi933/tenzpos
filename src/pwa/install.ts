// "Install TenzPOS": Chrome and Edge hand the page their own install question, which we keep until the owner asks for it.

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
}

let saved: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((l) => l());

/** Listens from the first moment: the browser offers once, early. */
export function watchInstall(target: Window = window): void {
  target.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    saved = e as InstallPrompt;
    changed();
  });
  target.addEventListener('appinstalled', () => {
    saved = null;
    changed();
  });
}

export const canInstall = (): boolean => saved !== null;
export function subscribeInstall(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export async function install(): Promise<void> {
  const p = saved;
  saved = null;
  changed();
  await p?.prompt();
}

/** Opened from its own icon, not in a browser tab. */
export const isInstalled = (): boolean => 
  window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as { standalone?: boolean }).standalone === true;
