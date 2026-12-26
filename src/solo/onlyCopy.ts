// Two tabs writing the same shop would damage it, so only one may hold it.
export const SOLO_LOCK = 'tenzpos-solo';

/** True when this tab now holds the shop (until it is closed or reloaded); false when another tab has it. */
export async function onlyCopy(locks: LockManager | undefined = navigator.locks): Promise<boolean> {
  // Browsers without Web Locks are turned away by browserProblem() before a shop is made.
  if (!locks) return true;
  return new Promise((resolve, reject) => {
    locks
      .request(SOLO_LOCK, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        // Held until the page goes away.
        return lock ? new Promise<never>(() => undefined) : undefined;
      })
      .catch(reject);
  });
}
