import { assertSen, type Sen } from './money';

/** Malaysian 5-sen cash rounding. Sign is preserved; adjustment = rounded - total. */
export function roundCash(total: Sen): { roundedSen: Sen; adjustmentSen: Sen } {
  assertSen(total);
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const digit = abs % 10;
  const base = abs - digit;
  let last: number;
  if (digit <= 2) last = 0;
  else if (digit <= 7) last = 5;
  else last = 10;
  const roundedSen = sign * (base + last) + 0; // + 0 normalises -0
  return { roundedSen, adjustmentSen: roundedSen - total + 0 };
}
