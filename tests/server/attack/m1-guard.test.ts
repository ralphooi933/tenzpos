// The check suggested for the unfolding numbers: it must refuse them without unfolding them, and let ordinary data through.
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const GUARD = `jsonb_path_exists($1::jsonb, '$.** ? (@.type() == "number" && (@ > 1000000000000000 || @ < -1000000000000000 || (@ > 0 && @ < 0.000000001) || (@ < 0 && @ > -0.000000001)))')`;

it('finds huge and tiny numbers anywhere, cheaply', async () => {
  const db = new PGlite();
  const found = async (v: string) => (await db.query<{ f: boolean }>(`select ${GUARD} as f`, [v])).rows[0]!.f;
  const heap = () => ((db as unknown as { mod?: { HEAPU8: Uint8Array } }).mod?.HEAPU8.length ?? 0) / 1024 / 1024;
  expect(await found('{"a":[1,0,-5,0.25,"1e131071",{"b":null}],"total":2147483647}')).toBe(false);
  const before = heap();
  const t0 = performance.now();
  expect(await found(`{"token":"x","lines":[{"y":[${Array(1000).fill('1e131071').join(',')}]}]}`)).toBe(true);
  expect(await found('{"a":{"b":[1e-16000]}}')).toBe(true);
  expect(await found('{"a":-1e131071}')).toBe(true);
  console.log('M1: guard took', Math.round(performance.now() - t0), 'ms and', heap() - before, 'MB');
  expect(heap() - before).toBeLessThan(20);
  await db.close();
});
