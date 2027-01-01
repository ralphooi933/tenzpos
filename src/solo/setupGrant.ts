// One PIN opens the setup and the whole back office. It is remembered until the person goes back to the counter, or for five
// minutes without a touch, on whatever screen they left it. It lives in memory only: a refresh forgets it.
import { useCallback, useEffect, useMemo, useRef } from 'react';

export const IDLE_MS = 5 * 60_000;

/** 'office': an owner or a manager. 'owner': the owner only. */
export type Need = 'office' | 'owner';
export interface Who {
  staffId: string;
  owner: boolean;
}

interface Grant extends Who {
  /** The last touch, on a clock that only goes forward and on the device's own: a sleeping tablet stops the first. */
  running: number;
  date: number;
  held?: boolean;
}

export interface SetupGrant {
  /** Who is remembered, if that is enough for `need`. */
  current(need: Need): string | null;
  start(who: Who): void;
  /** While the owner makes the test sale: a touch no longer keeps it alive, so it ends five minutes from now at the latest. */
  hold(): void;
  /** Who is signed in at the counter (null: nobody). During the test sale, anyone but the person remembered ends it. */
  atCounter(staffId: string | null): void;
  end(): void;
}

const stamp = (who: Who): Grant => ({ staffId: who.staffId, owner: who.owner, running: performance.now(), date: Date.now() });

export function useSetupGrant(first?: Who): SetupGrant {
  const grant = useRef<Grant | null>(null);
  const begun = useRef(false);
  const till = useRef<string | null>(null);
  if (!begun.current) {
    begun.current = true;
    if (first) grant.current = stamp(first);
  }
  const live = useCallback((): Grant | null => {
    const g = grant.current;
    if (g && (performance.now() - g.running >= IDLE_MS || Math.abs(Date.now() - g.date) >= IDLE_MS)) grant.current = null;
    if (g?.held && till.current !== null && till.current !== g.staffId) grant.current = null;
    return grant.current;
  }, []);
  useEffect(() => {
    const touch = () => {
      // Checked first: a touch after the five minutes does not bring it back.
      const g = live();
      if (g && !g.held) grant.current = stamp(g);
    };
    window.addEventListener('pointerdown', touch, true);
    window.addEventListener('keydown', touch, true);
    return () => {
      window.removeEventListener('pointerdown', touch, true);
      window.removeEventListener('keydown', touch, true);
    };
  }, [live]);
  return useMemo(
    () => ({
      current: (need) => {
        const g = live();
        if (!g || (need === 'owner' && !g.owner)) return null;
        // Used again: it lasts as before.
        if (g.held) grant.current = stamp(g);
        return g.staffId;
      },
      start: (who) => void (grant.current = stamp(who)),
      hold: () => {
        const g = live();
        if (g) g.held = true;
      },
      atCounter: (staffId) => {
        till.current = staffId;
        live();
      },
      end: () => void (grant.current = null),
    }),
    [live],
  );
}

/** While `active`, calls `onIdle` after five minutes without a touch. `screen` starts the five minutes again when it changes. */
export function useIdleLock(active: boolean, screen: string, onIdle: () => void): void {
  useEffect(() => {
    if (!active) return;
    let timer = setTimeout(onIdle, IDLE_MS);
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(onIdle, IDLE_MS);
    };
    window.addEventListener('pointerdown', reset);
    window.addEventListener('keydown', reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', reset);
      window.removeEventListener('keydown', reset);
    };
  }, [active, screen, onIdle]);
}
