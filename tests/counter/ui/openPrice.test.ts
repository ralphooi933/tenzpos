import { describe, expect, it } from 'vitest';
import { openPriceProblem } from '../../../src/counter/ui/components/AmountEntryDialog';

describe('openPriceProblem', () => {
  it('allows 0 when the variant has no minimum', () => {
    expect(openPriceProblem({}, 0)).toBeNull();
    expect(openPriceProblem({ openPriceMinSen: null, openPriceMaxSen: 5000 }, 0)).toBeNull();
    expect(openPriceProblem({ openPriceMinSen: 0 }, 0)).toBeNull();
  });
  it('rejects 0 below a minimum, and anything outside the limits', () => {
    expect(openPriceProblem({ openPriceMinSen: 100 }, 0)).toMatch(/at least RM 1\.00/);
    expect(openPriceProblem({ openPriceMaxSen: 500 }, 600)).toMatch(/at most RM 5\.00/);
    expect(openPriceProblem({}, 250)).toBeNull();
  });
  it('rejects a negative or fractional amount', () => {
    expect(openPriceProblem({}, -1)).not.toBeNull();
    expect(openPriceProblem({}, 1.5)).not.toBeNull();
  });
});
