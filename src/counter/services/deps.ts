import type { PosDb } from '../db/schema';

export interface Deps {
  db: PosDb;
  now: () => Date;
  newId: () => string;
  /**
   * Milliseconds on a clock that only goes forward, whatever the device's date does (the PIN lock is timed by it). Unset, as in
   * tests, means now().
   */
  elapsed?: () => number;
  /** PBKDF2 iterations for new PIN hashes; unset means the hashPin default (100_000). */
  pinIterations?: number;
}

export function realDeps(db: PosDb): Deps {
  return { db, now: () => new Date(), newId: () => crypto.randomUUID(), elapsed: () => performance.now() };
}
