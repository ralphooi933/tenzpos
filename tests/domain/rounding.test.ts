import { describe, expect, it } from 'vitest';
import { roundCash } from '../../src/domain/rounding';

describe('roundCash', () => {
  it('rounds to the nearest 5 sen by last digit', () => {
    const cases: [number, number][] = [[1050,1050],[1051,1050],[1052,1050],[1053,1055],[1054,1055],
      [1055,1055],[1056,1055],[1057,1055],[1058,1060],[1059,1060],[0,0],[-1052,-1050],[-1053,-1055]];
    for (const [input, out] of cases) expect(roundCash(input).roundedSen).toBe(out);
  });
  it('reports the adjustment', () => {
    expect(roundCash(1058)).toEqual({ roundedSen: 1060, adjustmentSen: 2 });
    expect(roundCash(1052)).toEqual({ roundedSen: 1050, adjustmentSen: -2 });
  });
  it('rejects non-integers', () => {
    expect(() => roundCash(10.5)).toThrow(RangeError);
  });
});
