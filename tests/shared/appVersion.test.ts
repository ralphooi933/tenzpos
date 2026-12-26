import { describe, expect, it } from 'vitest';
import { APP_VERSION, compareVersions } from '../../src/shared/appVersion';

describe('compareVersions', () => {
  it.each([
    ['0.6.0', '0.6.1', -1],
    ['0.10.0', '0.9.9', 1],
    ['1.0', '1.0.0', 0],
    ['0.6.0-beta', '0.6.0', 0],
    ['x.1', '0.1', 0],
  ] as const)('compareVersions %s %s', (a, b, want) => {
    expect(compareVersions(a, b)).toBe(want);
    expect(compareVersions(b, a)).toBe(want === 0 ? 0 : -want);
  });

  it('APP_VERSION falls back to a test version when the define is missing', () => {
    expect(APP_VERSION).toBe('0.0.0-test');
  });
});
