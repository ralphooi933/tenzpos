import type { PricingError } from '../../domain';

export type PinErrorReason = 'wrong' | 'locked' | 'format';
export class PinError extends Error {
  override name = 'PinError';
  readonly reason: PinErrorReason;
  /** For 'locked': how long until a PIN is taken again, in milliseconds. */
  readonly waitMs?: number;
  constructor(reason: PinErrorReason, waitMs?: number) {
    super(reason);
    this.reason = reason;
    this.waitMs = waitMs;
  }
}
/** What a locked PIN pad says: how many minutes to wait, rounded up. */
export function lockedMessage(e: PinError): string {
  const minutes = Math.max(1, Math.ceil((e.waitMs ?? 5 * 60_000) / 60_000));
  return `Too many tries — wait ${minutes} minute${minutes === 1 ? '' : 's'}`;
}
export class NoOpenShiftError extends Error {
  override name = 'NoOpenShiftError';
}
export class ShiftAlreadyOpenError extends Error {
  override name = 'ShiftAlreadyOpenError';
}
export class ValidationError extends Error {
  override name = 'ValidationError';
}
/** The cart failed priceCart validation; `errors` keeps every PricingError (including minSpendSen). */
export class PricingValidationError extends ValidationError {
  override name = 'PricingValidationError';
  readonly errors: PricingError[];
  constructor(errors: PricingError[]) {
    super(`pricing: ${errors.map((e) => e.code).join(', ')}`);
    this.errors = errors;
  }
}

/** The total is no longer the one on the screen. Nothing was saved. */
export class PriceChangedError extends ValidationError {
  override name = 'PriceChangedError';
  readonly shownSen: number;
  readonly newSen: number;
  constructor(shownSen: number, newSen: number) {
    super('The price has changed');
    this.shownSen = shownSen;
    this.newSen = newSen;
  }
}

/** ValidationError message when a requestId already belongs to a different record or action. */
export const REQUEST_REUSED = 'requestId reused';
