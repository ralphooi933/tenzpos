import { assertSen, type Sen } from './money';

/** Sale, refund and pre-order amounts are passed AFTER 5-sen rounding. */
export type CashEvent =
  | { kind: 'cash_sale'; roundedTotalSen: Sen }
  | { kind: 'cash_refund'; roundedTotalSen: Sen }
  | { kind: 'cash_in'; sen: Sen }
  | { kind: 'cash_out'; sen: Sen }
  | { kind: 'cash_preorder_payment'; roundedTotalSen: Sen }
  /** A reservation deposit taken in cash, and cash given back from one. Held money, not sales. */
  | { kind: 'cash_deposit'; sen: Sen }
  | { kind: 'cash_deposit_refund'; sen: Sen };

function amount(n: number): Sen {
  assertSen(n);
  if (n < 0) throw new RangeError(`Amount must not be negative, got ${n}`);
  return n;
}

export function expectedCash(openingFloatSen: Sen, events: CashEvent[]): Sen {
  let total = amount(openingFloatSen);
  for (const e of events) {
    switch (e.kind) {
      case 'cash_sale':
      case 'cash_preorder_payment':
        total += amount(e.roundedTotalSen);
        break;
      case 'cash_refund':
        total -= amount(e.roundedTotalSen);
        break;
      case 'cash_in':
      case 'cash_deposit':
        total += amount(e.sen);
        break;
      case 'cash_out':
      case 'cash_deposit_refund':
        total -= amount(e.sen);
        break;
    }
  }
  return total;
}

/** Counted minus expected; negative means the drawer is short. Expected may itself be negative (e.g. refunds exceed the float). */
export function cashDifference(countedSen: Sen, expectedSen: Sen): Sen {
  return amount(countedSen) - assertSen(expectedSen);
}

export function cashChange(totalSen: Sen, tenderedSen: Sen): Sen {
  amount(totalSen);
  amount(tenderedSen);
  if (tenderedSen < totalSen) throw new RangeError(`Tendered ${tenderedSen} is less than total ${totalSen}`);
  return tenderedSen - totalSen;
}

export interface CashBreakdown {
  float: Sen;
  cashSales: Sen;
  cashPreorders: Sen;
  /** Shown as a positive amount; it reduces expected cash. */
  cashRefunds: Sen;
  cashIn: Sen;
  /** Shown as a positive amount; it reduces expected cash. */
  cashOut: Sen;
  expected: Sen;
  /** Present only when the shift has them. */
  deposits?: Sen;
  depositRefunds?: Sen;
}

/** Splits a shift's cash events into the lines of the close-shift summary. `expected` equals expectedCash(float, events). */
export function cashBreakdown(openingFloatSen: Sen, events: CashEvent[]): CashBreakdown {
  let cashSales = 0;
  let cashPreorders = 0;
  let cashRefunds = 0;
  let cashIn = 0;
  let cashOut = 0;
  let deposits = 0;
  let depositRefunds = 0;
  for (const e of events) {
    switch (e.kind) {
      case 'cash_sale':
        cashSales += amount(e.roundedTotalSen);
        break;
      case 'cash_preorder_payment':
        cashPreorders += amount(e.roundedTotalSen);
        break;
      case 'cash_refund':
        cashRefunds += amount(e.roundedTotalSen);
        break;
      case 'cash_in':
        cashIn += amount(e.sen);
        break;
      case 'cash_out':
        cashOut += amount(e.sen);
        break;
      case 'cash_deposit':
        deposits += amount(e.sen);
        break;
      case 'cash_deposit_refund':
        depositRefunds += amount(e.sen);
        break;
    }
  }
  return {
    float: amount(openingFloatSen),
    cashSales,
    cashPreorders,
    cashRefunds,
    cashIn,
    cashOut,
    expected: expectedCash(openingFloatSen, events),
    ...(deposits ? { deposits } : {}),
    ...(depositRefunds ? { depositRefunds } : {}),
  };
}
