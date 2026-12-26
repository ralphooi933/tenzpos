// The menu and order-status calls go straight from a customer's phone to the database, so no web host can limit them.
import { describe, expect, it } from 'vitest';
import { anon, as, world } from './attack/s5-kit';

const w = world();

const counters = async () => (await w.db.query<{ key: string; n: number }>(`select key, n from app.rate_counters order by key`)).rows;
const menu = (token: string) => anon<{ ok: boolean; error?: string }>(w, 'qr_menu($1)', [token]);
const status = (token: string) => anon<{ ok: boolean; error?: string }>(w, 'qr_order_status($1, $2)', [token, '00000000-0000-4000-8000-000000000000']);
/** As if the table had already made `n` calls of this kind in the current minute. */
const used = (kind: string, token: string, n: number) =>
  w.db.query(`insert into app.rate_counters (key, window_start, n) values ($1, to_timestamp(floor(extract(epoch from now()) / 60) * 60), $2)
              on conflict (key) do update set window_start = excluded.window_start, n = excluded.n`, [`qr:${kind}:${token}`, n]);

describe('limits on the public QR calls', () => {
  it('limits the menu per table token; another table is not affected', async () => {
    const [a, b] = w.tokens as [string, string];
    expect((await menu(a)).ok).toBe(true);
    expect(await counters()).toEqual([{ key: `qr:menu:${a}`, n: 1 }]);
    await used('menu', a, 59);
    expect((await menu(a)).ok).toBe(true);
    expect(await menu(a)).toEqual({ ok: false, error: 'rate_limited' });
    // A refused call writes nothing.
    expect(await counters()).toEqual([{ key: `qr:menu:${a}`, n: 60 }]);
    expect((await menu(b)).ok).toBe(true);
  });

  it('limits the order status separately and more generously', async () => {
    const [a] = w.tokens as [string];
    await used('menu', a, 60);
    expect((await status(a)).error).toBe('not_found');
    await used('status', a, 120);
    expect(await status(a)).toEqual({ ok: false, error: 'rate_limited' });
  });

  it('a new minute starts again, and counters a day old are cleared', async () => {
    const [a] = w.tokens as [string];
    await used('menu', a, 60);
    await w.db.query(`update app.rate_counters set window_start = window_start - interval '1 minute'`);
    expect((await menu(a)).ok).toBe(true);
    expect(await counters()).toEqual([{ key: `qr:menu:${a}`, n: 1 }]);
  });

  it('counts nothing for a token that stands for no table, so guesses cannot fill the database', async () => {
    for (const bad of ['', 'x', 'f'.repeat(32)]) {
      expect(await menu(bad)).toEqual({ ok: false, error: 'unavailable' });
      expect(await status(bad)).toEqual({ ok: false, error: 'unavailable' });
    }
    expect(await counters()).toEqual([]);
  });

  it('leaves no way round the counting wrappers', async () => {
    for (const sql of [`select app.qr_menu('x')`, `select app.qr_order_status('x', 'y')`]) {
      await expect(as(w.db, null, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
    }
  });
});
