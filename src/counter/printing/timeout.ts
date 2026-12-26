import { PrinterError } from './types';

/**
 * Rejects with a `timeout` PrinterError if `p` has not settled after `ms`. A native call that hangs
 * (printer off, link half-open) would otherwise block the print queue forever. If `p` rejects after the
 * timeout fired, that late rejection is swallowed rather than reported as unhandled.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string, partial = false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PrinterError('timeout', partial, `${what} timed out`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
