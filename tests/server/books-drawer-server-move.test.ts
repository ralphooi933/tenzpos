import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, bootServer } from './harness';

// What history clean-up kept of the drawers moves with the shop to a server; rights; deleting the shop.
let db: PGlite;
const call = async (user: string, name: string, args: Record<string, unknown>): Promise<any> => {
  const n = Object.keys(args);
  return as(db, user, async (tx) => ((await tx.query<{ r: any }>(`select public.${name}(${n.map((x, i) => `${x} => $${i + 1}`).join(', ')}) as r`, n.map((x) => (typeof args[x] === 'object' ? JSON.stringify(args[x]) : args[x])))).rows[0]!.r));
};
const owner = async () => { const user = await addAuthUser(db); const shop = (await call(user, 'create_shop_accepting', { p_name: 'S', p_terms_version: TERMS_VERSION })) as string;
  await db.query('insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing', [shop]); return { user, shop }; };
const h = (s: string) => s.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');
const one = async (sql: string, p: unknown[]) => (await db.query<any>(sql, p)).rows;
const cash = async (shop: string) => (await one(`select app.books_balance($1, array['cash'], null)::int as c, app.books_balance($1, array['drawer_open'], null)::int as o, app.books_balance($1, array['opening_difference'], null)::int as d`, [shop]))[0];
beforeAll(async () => { db = await bootServer({ emptyDatabase: true, supabaseDefaults: true }); });

it('the kept drawer rows travel to a server, nothing is booked twice, and the next shift is compared with them', async () => {
  const o = await owner(); const staff = randomUUID();
  await call(o.user, 'claim_first_owner', { p_staff_id: staff, p_name: 'Boss', p_pin: { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 } });
  const out = (await one('select id from outlets where shop_id = $1', [o.shop]))[0].id;
  await call(o.user, 'bo_books_write', { p: { op: 'enable', start_date: '2026-12-01' } });
  const put = (id: string, a: string, f: number, b: string, c: number) => db.exec(`set session_replication_role = replica; insert into shifts (shop_id, id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, outlet_id) values ('${o.shop}', '${id}', 'T1', '${a}', '${staff}', ${f}, '${b}', '${staff}', ${c}, ${f}, '${out}'); set session_replication_role = origin`);
  await put(randomUUID(), '2026-11-30 10:00+00', 50000, '2026-11-30 18:00+00', 50000);
  await put(randomUUID(), '2026-12-02 01:00+00', 50000, '2026-12-02 10:00+00', 49000);
  await call(o.user, 'bo_books_write', { p: { op: 'refresh' } });
  await db.query(`select app.books_before_cleanup($1, '2026-12-10')`, [o.shop]);
  await db.exec(`set session_replication_role = replica; delete from shifts where shop_id = '${o.shop}'; set session_replication_role = origin`);
  await db.query(`select app.books_after_cleanup($1)`, [o.shop]);
  const before = await cash(o.shop); expect(before.c).toBe(49000);
  const rows: Record<string, any[]> = {};
  for (const t of ['outlets', 'staff', 'cash_drawers', 'books_settings', 'books_accounts', 'journal_entries', 'journal_lines', 'books_skipped']) {
    const cols = (await one('select cols from app.import_tables where tbl = $1', [t]))[0].cols;
    rows[t] = (await one(`select to_jsonb(x) as r from (select ${cols.join(', ')} from ${t} where shop_id = $1) x`, [o.shop])).map((r) => r.r);
  }
  const n = await owner();
  const { jobId: job } = await call(n.user, 'bo_import_start', { p: { shop: n.shop, source: randomUUID() } });
  const chunks: unknown[] = [];
  for (const [table, r] of Object.entries(rows)) { await call(n.user, 'bo_import_chunk', { p: { job, table, seq: 0, hash: h(`${table}0`), rows: r } }); chunks.push({ table, seq: 0, hash: h(`${table}0`) }); }
  const commit = (expected: unknown) => call(n.user, 'bo_import_commit', { p: { job, chunks, expected, fingerprint: h('f') } });
  let res = await commit({}); if (!res.ok && res.differences) res = await commit(Object.fromEntries(res.differences.map((d: any) => [d.key, d.server])));
  expect(res).toMatchObject({ ok: true });
  expect((await call(n.user, 'bo_books_write', { p: { op: 'refresh' } })).posted).toBe(0);
  expect(await cash(n.shop)).toEqual(before);
  expect(await one(`select k.source_type, k.sen::int, k.day::text, (o.shop_id = k.shop_id) as mine from books_skipped k join outlets o on o.id = k.outlet_id where k.shop_id = $1 order by 1`, [n.shop]))
    .toEqual([{ source_type: 'drawer_first', sen: 50000, day: '2026-12-01', mine: true }, { source_type: 'drawer_held', sen: 50000, day: '2026-12-01', mine: true }, { source_type: 'drawer_left', sen: 49000, day: '2026-12-02', mine: true }]);
  const no = (await one('select id from outlets where shop_id = $1', [n.shop])); expect(no).toHaveLength(1);
  await db.exec(`set session_replication_role = replica; insert into shifts (shop_id, id, device_id, opened_at, opened_by, opening_float_sen, outlet_id) values ('${n.shop}', '${randomUUID()}', 'T1', '2026-12-20', 'x', 48000, '${no[0].id}'); set session_replication_role = origin`);
  await call(n.user, 'bo_books_write', { p: { op: 'refresh' } });
  expect((await cash(n.shop)).c).toBe(48000); expect((await cash(o.shop)).c).toBe(49000);
  // Deleting the first shop leaves the second alone.
  await db.exec(`update app.deployment_config set purge_enabled = true`);
  await db.query(`insert into app.shop_deletions (shop_id, requested_by, requested_at, purge_after) values ($1, $2, now() - interval '40 days', now() - interval '1 day')`, [o.shop, o.user]);
  await db.query(`select public.close_shop($1)`, [o.shop]);
  await db.query(`update app.shop_deletions set retain_until = now() - interval '1 second' where shop_id = $1`, [o.shop]);
  const purged = await db.query(`select public.purge_shop($1)`, [o.shop]).then(() => 'ok', (e) => String(e.message));
  expect(purged).toBe('ok');
  expect(await one('select 1 from books_skipped where shop_id = $1', [o.shop])).toEqual([]);
  expect(await one('select 1 from books_skipped where shop_id = $1', [n.shop])).toHaveLength(3);
});
it('every drawer function and the view are closed to the API roles, with a fixed search path', async () => {
  const f = await one(`select p.oid::regprocedure::text as f, p.prosecdef as def, coalesce(array_to_string(p.proconfig, ' '), '') like '%search_path=pg_catalog, public, pg_temp%' as path,
      has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute') as open
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and (p.proname ~ '^books_(shift|after|cash_before|opening_cash|prestart|gap|suggest|pending|post_|till|live|link|items|records|drawer|before)' or p.proname in ('b5_shifts', 'b5_drawer')) and p.prokind = 'f'`, []);
  expect(f.length).toBeGreaterThan(20);
  expect(f.filter((x) => x.open)).toEqual([]);
  expect(f.filter((x) => !x.path).map((x) => x.f)).toEqual([]);
  expect(await one(`select r from unnest(array['anon', 'authenticated', 'service_role']) r where has_table_privilege(r, 'app.books_after_rows', 'select') or has_table_privilege(r, 'app.books_after_rows', 'insert')`, [])).toEqual([]);
});
