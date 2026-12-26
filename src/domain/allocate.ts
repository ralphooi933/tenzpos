import { assertSen, type Sen } from './money';

/**
 * Split `total` across lines proportionally to `weights`, flooring each share.
 * Leftover sen go one at a time to the largest weights (ties to lower index).
 * All-zero weights put the whole total on index 0. Result always sums to total.
 */
export function allocate(total: Sen, weights: Sen[]): Sen[] {
  assertSen(total);
  weights.forEach(assertSen);
  if (total < 0) throw new RangeError(`total must be >= 0, got ${total}`);
  if (weights.some((w) => w < 0)) throw new RangeError('weights must be >= 0');
  if (weights.length === 0) {
    if (total !== 0) throw new RangeError('cannot allocate a non-zero total across no lines');
    return [];
  }
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map((_, i) => (i === 0 ? total : 0));

  const shares = weights.map((w) => Number((BigInt(total) * BigInt(w)) / BigInt(sum)));
  let leftover = total - shares.reduce((a, b) => a + b, 0);
  const order = weights.map((_, i) => i).sort((a, b) => (weights[b] ?? 0) - (weights[a] ?? 0) || a - b);
  for (let k = 0; leftover > 0; k = (k + 1) % order.length, leftover--) {
    const idx = order[k] as number;
    shares[idx] = (shares[idx] ?? 0) + 1;
  }
  return shares;
}
