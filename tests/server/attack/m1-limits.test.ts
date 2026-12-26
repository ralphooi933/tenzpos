// Attack: small requests that cost the shared database far more than they should.
import { beforeAll, describe, expect, it } from 'vitest';
import { as } from '../harness';
import { boot, boss, hash, type Kit } from './m1-kit';

let k: Kit;
beforeAll(async () => {
  k = await boot();
});

/** The WebAssembly memory of this PGlite; it only grows, so it shows the most a call has needed. */
const heapMb = () => {
  const m = (k.db as unknown as { mod?: { HEAPU8: Uint8Array }; Module?: { HEAPU8: Uint8Array } });
  return (m.mod ?? m.Module)!.HEAPU8.length / 1024 / 1024;
};
/** 1e131071 is 8 characters in a request and a 131,072-digit number as text. */
const bomb = (n: number) => `[${Array.from({ length: n }, () => '1e131071').join(',')}]`;

describe('numbers that unfold', () => {
  it('an anonymous QR order of under 10 kB does not take 100 MB of the database', async () => {
    const body = `{"token":"nobody","x":${bomb(1000)}}`;
    expect(body.length).toBeLessThan(10_000);
    const before = heapMb();
    const answer = await as(k.db, null, async (tx) => (await tx.query<{ r: unknown }>('select public.qr_place_order($1::jsonb) as r', [body])).rows[0]!.r);
    const grew = heapMb() - before;
    console.log('qr_place_order', body.length, 'bytes sent;', grew, 'MB more memory; answer', JSON.stringify(answer));
    expect(grew).toBeLessThan(20);
  });

  it('an import piece of under 10 kB does not either', async () => {
    const { user, shop } = await k.newOwner();
    const job = await k.start(user, shop);
    const text = `{"job":"${job}","table":"categories","seq":0,"hash":"${hash('x')}","rows":[{"name":${bomb(1000)}}]}`;
    const t0 = performance.now();
    // A harmless piece first: the first import call of a database grows PGlite's memory by one step whatever it holds.
    const warm = await k.newOwner();
    const warmJob = await k.start(warm.user, warm.shop);
    await as(k.db, warm.user, (tx) => tx.query('select public.bo_import_chunk($1::jsonb)',
      [`{"job":"${warmJob}","table":"categories","seq":0,"hash":"${hash('x')}","rows":[{"name":"x"}]}`]));
    // The test above takes no memory now that the check is in, so this one can measure its own call.
    const before = heapMb();
    const said = await as(k.db, user, (tx) => tx.query('select public.bo_import_chunk($1::jsonb)', [text])).then(() => 'taken', (e: Error) => e.message);
    const ms = performance.now() - t0;
    const grew = heapMb() - before;
    console.log('bo_import_chunk', text.length, 'bytes sent;', grew, 'MB more memory;', Math.round(ms), 'ms;', said);
    expect(said).toContain('rejected: bad payload');
    expect(grew).toBeLessThan(20);
  });
});

describe('limits that forget', () => {
  it('counts a refused import piece against the caller', async () => {
    const { user, shop } = await k.newOwner();
    const job = await k.start(user, shop);
    for (let i = 0; i < 5; i++) await expect(k.send(user, job, 'categories', [1])).rejects.toThrow('bad row');
    const r = await k.db.query<{ n: number }>('select n from app.rate_counters where key = $1', [`import:chunk:${user}`]);
    expect(r.rows[0]?.n ?? 0).toBe(5);
  });

  it('gives a ten-minute call a limit on how long it waits for a lock', async () => {
    const c = (await k.db.query<{ c: string[] }>(`select proconfig as c from pg_proc where proname = 'bo_import_commit'`)).rows[0]!.c;
    expect(c).toContain('statement_timeout=10min');
    const job = (await k.db.query<{ d: string }>(`select prosrc as d from pg_proc where proname = 'import_job'`)).rows[0]!.d;
    // Second and later commits of one job queue on its row for up to ten minutes each, every one holding an API connection.
    expect(c.some((x) => x.startsWith('lock_timeout=')) || /for update (nowait|skip locked)/.test(job)).toBe(true);
  });

  it('has some limit on how many commits run at once, for one account or for all', async () => {
    const src = (await k.db.query<{ d: string }>(`select string_agg(prosrc, ' ') as d from pg_proc where proname in ('bo_import_commit', 'import_job', 'import_owner')`)).rows[0]!.d;
    expect(/pg_try_advisory/.test(src)).toBe(true);
  });

  it('does not let one unpaid account move 400 MB into each of ten shops', async () => {
    // The 400 MB cap counts waiting pieces only; a finished commit deletes them and the next shop starts from zero.
    const user = (await k.newOwner('One')).user;
    const { TERMS_VERSION } = await import('../../../src/shared/terms');
    const waiting: number[] = [];
    for (let i = 0; i < 3; i++) {
      const shop = await k.call(user, 'create_shop_accepting', { p_name: `S${i}`, p_terms_version: TERMS_VERSION });
      // Without the rule of one trial per account, so that this limit is tested on its own.
      await k.db.query(`update shops set trial_ends_at = now() + interval '7 days' where id = $1`, [shop]);
      const rows = Array.from({ length: 200 }, () => ({ id: crypto.randomUUID(), name: 'x'.repeat(5000), sort_order: 0, active: true }));
      expect(await k.run(user, shop, { staff: [boss()], categories: rows })).toMatchObject({ ok: true });
      waiting.push(Number((await k.db.query<{ n: string }>(
        'select coalesce(sum(c.bytes), 0) as n from app.import_chunks c join app.import_jobs j on j.id = c.job_id where j.started_by = $1', [user])).rows[0]!.n));
    }
    const kept = Number((await k.db.query<{ n: string }>(
      `select sum(octet_length(name)) as n from categories c join shop_members m on m.shop_id = c.shop_id where m.user_id = $1`, [user])).rows[0]!.n);
    console.log('kept by one trial account', kept, 'counted against the cap', waiting);
    // What the cap sees should not fall back to zero while the data stays.
    expect(waiting.at(-1)).toBeGreaterThan(0);
  });
});
