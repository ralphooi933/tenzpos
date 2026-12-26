export type Sen = number;
export type BasisPoints = number;

export function assertSen(n: number): Sen {
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new RangeError(`Expected an integer number of sen, got ${n}`);
  }
  return n;
}

/** Applies a basis-point percentage, rounding half up to the sen. Sign is preserved. */
export function percentOf(amount: Sen, bp: BasisPoints): Sen {
  assertSen(amount);
  if (!Number.isFinite(bp) || !Number.isInteger(bp)) {
    throw new RangeError(`Expected an integer number of basis points, got ${bp}`);
  }
  const abs = Math.abs(amount);
  const result = Math.floor((abs * bp + 5000) / 10000);
  return amount < 0 ? -result : result;
}

/** The amount without the RM prefix or sign, e.g. "1,234.50". */
export function formatAmount(sen: Sen): string {
  assertSen(sen);
  const abs = Math.abs(sen);
  const ringgit = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  // Thousands are grouped by hand (not toLocaleString) so every device and the Edge Function agree.
  const grouped = String(ringgit).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped}.${cents}`;
}

export function formatRM(sen: Sen): string {
  return `${sen < 0 ? '-' : ''}RM ${formatAmount(sen)}`;
}

const RM_TEXT = /^(?:rm\s*)?(\d+)(?:\.(\d{1,2}))?$/i;

/** Parses "13.5", "13.50", "RM 13.50", "rm13.50" or "54" into sen; null for anything else (extra decimals, negatives, text). */
export function parseRM(text: string): Sen | null {
  const m = RM_TEXT.exec(text.trim());
  if (!m) return null;
  const sen = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  return Number.isSafeInteger(sen) ? sen : null;
}
