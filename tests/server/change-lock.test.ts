// The change log's lock and the jobs that go through every shop (20261225622000).
//
// PGlite has one connection, so two writers cannot be raced here. What can be checked is everything the argument in the
// migration stands on: who takes which lock and when (before the number is drawn), who writes the log, who reads it, and
// that the log's sequence is not cached.
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { addShop, bootServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ emptyDatabase: true });
}, 120_000);

const held = `select classid::text || ':' || objid::text || ':' || objsubid as k from pg_locks where locktype = 'advisory' and granted`;
const keyOf = async (shop: string) =>
  `7420001:${(await db.query<{ k: string }>('select (hashtext($1)::bigint & 4294967295)::text as k', [shop])).rows[0]!.k}:2`;

describe('the change-log lock', () => {
  it('is the writing shop’s own, so another shop’s writes never wait for it', async () => {
    const a = await addShop(db, 'A');
    const b = await addShop(db, 'B');
    // Worked out before the transaction: PGlite has one connection, so asking outside it from inside would wait for ever.
    const [keyA, keyB] = [await keyOf(a), await keyOf(b)];
    await db.transaction(async (tx) => {
      await tx.query(`insert into categories (shop_id, id, name) values ($1, $2, 'x')`, [a, randomUUID()]);
      const locks = (await tx.query<{ k: string }>(held)).rows.map((r) => r.k);
      expect(locks).toContain(keyA);
      expect(locks).not.toContain(keyB);
      // The old lock for the whole server.
      expect(locks).not.toContain('0:7420001:1');
      await tx.query('delete from categories where shop_id = $1', [a]);
      expect((await tx.query<{ k: string }>(held)).rows.map((r) => r.k)).not.toContain(keyB);
    });
  });

  it('is held before the change gets its number, on insert, update and delete', async () => {
    const shop = await addShop(db, 'Order');
    const id = randomUUID();
    const seqName = (await db.query<{ n: string }>(`select pg_get_serial_sequence('public.change_log', 'seq') as n`)).rows[0]!.n;
    const real = (await db.query<{ d: string }>(`select pg_get_functiondef('app.change_lock(uuid)'::regprocedure) as d`)).rows[0]!.d;
    // Stands in for the lock and notes how far the numbering had got when it was asked for.
    await db.exec(`create table public.test_seen (last bigint, shop uuid);
      create or replace function app.change_lock(p_shop uuid) returns void language plpgsql security definer as
      $$ begin insert into public.test_seen select last_value, p_shop from ${seqName}; end $$`);
    try {
      for (const sql of [`insert into categories (shop_id, id, name) values ($1, $2, 'x')`,
        `update categories set name = 'y' where shop_id = $1 and id = $2`, `delete from categories where shop_id = $1 and id = $2`]) {
        await db.exec('delete from public.test_seen');
        const before = Number((await db.query<{ n: string }>(`select max(seq)::text as n from change_log`)).rows[0]!.n);
        await db.query(sql, [shop, id]);
        const drawn = (await db.query<{ seq: string }>('select seq::text from change_log where seq > $1 and shop_id = $2 order by seq', [before, shop])).rows.map((r) => Number(r.seq));
        const asked = (await db.query<{ last: string; shop: string }>('select last::text, shop from public.test_seen order by last')).rows;
        expect(drawn.length, sql).toBeGreaterThan(0);
        expect(asked.map((a) => a.shop), sql).toContain(shop);
        expect(Number(asked[0]!.last), sql).toBeLessThan(drawn[0]!);
      }
    } finally {
      await db.exec(real);
      await db.exec('drop table public.test_seen');
    }
  });

  it('has no user left of the old lock for the whole server', async () => {
    const old = await db.query(`select p.oid::regprocedure::text as f from pg_proc p where p.prosrc ~ 'advisory_xact_lock\\(7420001\\)'`);
    expect(old.rows).toEqual([]);
  });

  it('is taken by every function that writes the log, and every reader reads one shop only', async () => {
    const fns = (await db.query<{ name: string; src: string }>(
      `select p.oid::regprocedure::text as name, p.prosrc as src from pg_proc p where p.prosrc ~* 'change_log'`)).rows;
    const writers = fns.filter((f) => /insert\s+into\s+(public\.)?change_log/i.test(f.src));
    expect(writers.map((f) => f.name).sort()).toEqual(['bo_import_commit(jsonb)', 'log_change()']);
    for (const f of writers) {
      expect(f.src, f.name).toContain('app.change_lock(');
      expect(f.src.indexOf('app.change_lock('), f.name).toBeLessThan(f.src.search(/insert\s+into\s+(public\.)?change_log/i));
    }
    for (const f of fns) {
      for (const m of f.src.matchAll(/from\s+(public\.)?change_log\b[^;]{0,80}/gi)) expect(m[0], f.name).toMatch(/shop_id\s*=/);
    }
    const seq = (await db.query<{ c: string }>(`select s.seqcache::text as c from pg_sequence s where s.seqrelid = pg_get_serial_sequence('public.change_log', 'seq')::regclass`)).rows[0]!;
    expect(seq.c).toBe('1');
  });
});

describe('the nightly jobs', () => {
  async function shopWithExpired(members: number): Promise<string> {
    const shop = await addShop(db, 'Points');
    for (let i = 0; i < members; i++) {
      const m = randomUUID();
      await db.query(`insert into members (shop_id, id, phone, name) values ($1, $2, $3, 'M')`, [shop, m, `+601${String(10_000_000 + i)}`]);
      await db.query(`insert into points_ledger (shop_id, id, member_id, request_id, kind, points, expires_at, note) values ($1, $2, $3, $4, 'earn', 3, now() - interval '1 day', '')`,
        [shop, randomUUID(), m, randomUUID()]);
    }
    return shop;
  }
  const points = async (shop: string) =>
    Number((await db.query<{ n: number }>('select coalesce(sum(points_balance), 0)::int as n from members where shop_id = $1', [shop])).rows[0]!.n);
  const run = async (job: string, shop: string) =>
    (await db.query<{ ok: boolean; error: string | null; done_on: string | null }>('select ok, error, done_on from app.job_runs where job = $1 and shop_id = $2', [job, shop])).rows[0];

  it('expires points shop by shop, in pieces that commit, and one shop’s failure is recorded and stops nobody', async () => {
    const bad = await shopWithExpired(2);
    const good = await shopWithExpired(5);
    await db.exec(`create function public.test_break() returns trigger language plpgsql as $$ begin raise exception 'broken shop'; end $$;
      create trigger test_break before insert on points_ledger for each row when (new.kind = 'expire' and new.shop_id = '${bad}') execute function public.test_break()`);
    try {
      // Procedures can only commit when called outside a transaction, as the scheduler does.
      await db.exec('call app.points_expiry_job(100, 2)');
    } finally {
      await db.exec('drop trigger test_break on points_ledger; drop function public.test_break()');
    }
    expect(await points(good)).toBe(0);
    expect(await points(bad)).toBe(6);
    expect(await run('points-expiry', good)).toMatchObject({ ok: true, error: null });
    expect(await run('points-expiry', bad)).toMatchObject({ ok: false, error: expect.stringContaining('broken shop') });
    expect((await db.query(held)).rows).toEqual([]);
  });

  it('the one-transaction form also records a failing shop and goes on', async () => {
    const bad = await shopWithExpired(1);
    const good = await shopWithExpired(1);
    await db.exec(`create function public.test_break() returns trigger language plpgsql as $$ begin raise exception 'broken shop'; end $$;
      create trigger test_break before insert on points_ledger for each row when (new.kind = 'expire' and new.shop_id = '${bad}') execute function public.test_break()`);
    try {
      await db.query('select app.run_points_expiry()');
    } finally {
      await db.exec('drop trigger test_break on points_ledger; drop function public.test_break()');
    }
    expect(await points(good)).toBe(0);
    expect(await run('points-expiry', bad)).toMatchObject({ ok: false });
  });

  it('purges old audit rows shop by shop', async () => {
    const shop = await addShop(db, 'Audit');
    await db.exec('call app.audit_purge_job()');
    expect(await run('audit-purge', shop)).toMatchObject({ ok: true });
  });

  it('clears old rate counters in its own job, never inside a caller’s', async () => {
    await db.query(`insert into app.rate_counters values ('old', now() - interval '2 days', 1)`);
    for (let i = 0; i < 200; i++) await db.query(`select app.rate_hit($1, 5, 60)`, [`k${i}`]);
    expect((await db.query(`select 1 from app.rate_counters where key = 'old'`)).rows).toHaveLength(1);
    await db.query('select app.rate_cleanup()');
    expect((await db.query(`select 1 from app.rate_counters where key = 'old'`)).rows).toEqual([]);
  });
});
