// The person who just chose the owner PIN is not asked for it again while they stay with the set-up. Five minutes without a touch
// ends that, on whatever screen they left it.
import { useCallback, useEffect, useRef } from 'react';

export const IDLE_MS = 5 * 60_000;

interface Grant {
  staffId: string;
  /** The last touch, on a clock that only goes forward and on the device's own: a sleeping tablet stops the first. */
  running: number;
  date: number;
}

export function useSetupGrant(staffId: string | undefined): { current: () => string | null; end: () => void } {
  const grant = useRef<Grant | null>(staffId ? { staffId, running: performance.now(), date: Date.now() } : null);
  const current = useCallback((): string | null => {
    const g = grant.current;
    if (!g) return null;
    if (performance.now() - g.running >= IDLE_MS || Math.abs(Date.now() - g.date) >= IDLE_MS) grant.current = null;
    return grant.current?.staffId ?? null;
  }, []);
  const end = useCallback(() => void (grant.current = null), []);
  useEffect(() => {
    const touch = () => {
      // Checked first: a touch after the five minutes does not bring it back.
      if (current() === null) return;
      grant.current = { ...grant.current!, running: performance.now(), date: Date.now() };
    };
    window.addEventListener('pointerdown', touch, true);
    window.addEventListener('keydown', touch, true);
    return () => {
      window.removeEventListener('pointerdown', touch, true);
      window.removeEventListener('keydown', touch, true);
    };
  }, [current]);
  return { current, end };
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
