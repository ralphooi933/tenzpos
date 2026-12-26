import { useEffect, useState } from 'react';
import type { TillLink } from '../../services/moneyBooks';

/**
 * Money already seen somewhere else that paid a supplier: cash taken out at the till, or a line of a bank statement. Those
 * screens send the person to Pay suppliers with it filled in, so there is one way to pay and it is counted once. Kept in
 * memory only: after a reload the screen is the ordinary one.
 */
export type PayPreset =
  | { kind: 'cash'; link: TillLink; sen: number; day: string }
  | { kind: 'bank'; bankLineId: string; sen: number; day: string; bankId: string; description: string };

let waiting: PayPreset | null = null;

export function payWith(p: PayPreset): void {
  waiting = p;
  window.location.hash = '#/books/pay';
}

export function usePayPreset(): [PayPreset | null, () => void] {
  const [preset, setPreset] = useState(() => waiting);
  useEffect(() => {
    waiting = null;
  }, []);
  return [preset, () => setPreset(null)];
}
