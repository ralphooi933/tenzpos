// Asking the browser to keep the app's data. A browser may otherwise remove a website's data when the disk runs low.

const CHANGED = 'tenzpos-kept';

/** True when the browser promises to keep the data, false when it does not, null when it cannot say. */
export async function isKept(storage: StorageManager | undefined = navigator.storage): Promise<boolean | null> {
  try {
    return storage?.persisted ? await storage.persisted() : null;
  } catch {
    return null;
  }
}

/** Asks (Firefox shows the person a question; other browsers decide by themselves) and reports the answer. */
export async function askToKeep(storage: StorageManager | undefined = navigator.storage): Promise<boolean | null> {
  let kept: boolean | null = null;
  try {
    kept = storage?.persist ? await storage.persist() : null;
  } catch {
    kept = null;
  }
  window.dispatchEvent(new Event(CHANGED));
  return kept;
}

export function onKeptChange(listener: () => void): () => void {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}

let asked = false;

/** The hosted counter asks once each time it is loaded. */
export function askToKeepOnce(): void {
  if (asked) return;
  asked = true;
  void askToKeep();
}
