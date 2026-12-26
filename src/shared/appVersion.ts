declare const __APP_VERSION__: string | undefined;

/** The version of this build; the Vite define sets it, and Vitest (no define) gets a test value. */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0-test';

const part = (s: string): number => {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : 0;
};

/** Numeric dotted compare ("0.10.0" is above "0.9.9"); a non-numeric part sorts as 0 and a suffix is ignored. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = a.split('.').map(part);
  const pb = b.split('.').map(part);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
