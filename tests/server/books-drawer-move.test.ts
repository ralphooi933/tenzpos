// Moving a shop to a server: links and "after closing" keep pointing at the moved shift and till record, never at another shop's.
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, bootServer } from './harness';
let db: PGlite;
const call = async (user: string, name: string, args: Record<string, unknown>): Promise<any> => {
  const n = Object.keys(args);
  return as(db, user, async (tx) => ((await tx.query<{ r: any }>(`select public.${name}(${n.map((x, i) => `${x} => $${i + 1}`).join(', ')}) as r`, n.map((x) => (typeof args[x] === 'object' ? JSON.stringify(args[x]) : args[x])))).rows[0]!.r));
};
const owner = async () => { const user = await addAuthUser(db); return { user, shop: (await call(user, 'create_shop_accepting', { p_name: 'S', p_terms_version: TERMS_VERSION })) as string }; };
const PIN = { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 };
beforeAll(async () => { db = await bootServer({ emptyDatabase: true }); });
const h = (s: string) => s.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');
const TABLES = ['outlets', 'staff', 'cash_drawers', 'shifts', 'cash_movements', 'expenses', 'money_moves', 'books_links'];

async function source() {
  const o = await owner();
  const [staff, sh, mv, ex, mm] = Array.from({ length: 5 }, () => randomUUID());
  await call(o.user, 'claim_first_owner', { p_staff_id: staff, p_name: 'Boss', p_pin: PIN });
  const out = (await db.query<{ id: string }>('select id from outlets where shop_id = $1', [o.shop])).rows[0]!.id;
  await db.exec(`set session_replication_role = replica;
    insert into shifts (shop_id, id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, outlet_id) values ('${o.shop}', '${sh}', 'T1', '2026-12-01', '${staff}', 0, '2026-12-01 10:00', '${staff}', 9000, 9000, '${out}');
    insert into cash_movements (shop_id, id, device_id, request_id, shift_id, kind, sen, reason, staff_id, created_at, outlet_id) values ('${o.shop}', '${mv}', 'T1', '${randomUUID()}', '${sh}', 'cash_out', 500, 'x', '${staff}', '2026-12-01', '${out}');
    insert into expenses (shop_id, id, request_id, expense_date, amount_sen, category, paid_from) values ('${o.shop}', '${ex}', 'e', '2026-12-01', 500, 'other', 'drawer');
    insert into money_moves (shop_id, id, request_id, move_date, from_pot, to_pot, amount_sen, after_shift_id) values ('${o.shop}', '${mm}', 'm', '2026-12-01', 'cash', 'bank', 700, '${sh}');
    insert into books_links (shop_id, record_kind, record_id, item_kind, is_out, movement_id, sen) values ('${o.shop}', 'expense', '${ex}', 'cash', true, '${mv}', 500);
    insert into books_links (shop_id, record_kind, item_kind, is_out, shift_id, sen) values ('${o.shop}', 'left', 'count', false, '${sh}', 100);
    set session_replication_role = origin`);
  const rows: Record<string, any[]> = {};
  for (const t of TABLES) {
    const cols = (await db.query<{ cols: string[] }>('select cols from app.import_tables where tbl = $1', [t])).rows[0]!.cols;
    rows[t] = (await db.query<{ r: any }>(`select to_jsonb(x) as r from (select ${cols.join(', ')} from ${t} where shop_id = $1) x`, [o.shop])).rows.map((r) => r.r);
  }
  return { ...o, rows, sh: sh!, mv: mv! };
}
async function load(rows: Record<string, any[]>) {
  const { user, shop } = await owner();
  const { jobId: job } = await call(user, 'bo_import_start', { p: { shop, source: randomUUID() } });
  const chunks: unknown[] = [];
  for (const [table, r] of Object.entries(rows)) { const a = await call(user, 'bo_import_chunk', { p: { job, table, seq: 0, hash: h(`${table}0`), rows: r } }); if (a?.ok === false) return { shop, result: a }; chunks.push({ table, seq: 0, hash: h(`${table}0`) }); }
  const commit = (expected: unknown) => call(user, 'bo_import_commit', { p: { job, chunks, expected, fingerprint: h('f') } });
  let result = await commit({});
  if (!result.ok && result.differences) result = await commit(Object.fromEntries(result.differences.map((d: any) => [d.key, d.server])));
  return { shop, result };
}

it('links and after closing move with the records they name', async () => {
  const s = await source();
  const { shop, result } = await load(s.rows);
  expect(result).toMatchObject({ ok: true });
  expect((await db.query(`select l.record_kind, m.sen::int as moved, h.counted_cash_sen as counted, e.amount_sen::int as record from books_links l
    left join cash_movements m on m.shop_id = l.shop_id and m.id = l.movement_id left join shifts h on h.shop_id = l.shop_id and h.id = l.shift_id
    left join expenses e on e.shop_id = l.shop_id and e.id = l.record_id where l.shop_id = $1 order by 1`, [shop])).rows)
    .toEqual([{ record_kind: 'expense', moved: 500, counted: null, record: 500 }, { record_kind: 'left', moved: null, counted: 9000, record: null }]);
  expect((await db.query(`select h.counted_cash_sen as c from money_moves m join shifts h on h.shop_id = m.shop_id and h.id = m.after_shift_id where m.shop_id = $1`, [shop])).rows).toEqual([{ c: 9000 }]);
});
it('a file that names another shop\'s shift does not reach it', async () => {
  const v = await source(); const s = await source();
  s.rows.money_moves![0].after_shift_id = v.sh;
  s.rows.books_links!.forEach((l) => { if (l.shift_id) l.shift_id = v.sh; else l.movement_id = v.mv; });
  const { shop } = await load(s.rows);
  expect((await db.query(`select 1 from money_moves where shop_id = $1 and after_shift_id = $2 union all select 1 from books_links where shop_id = $1 and (shift_id = $2 or movement_id = $3)`, [shop, v.sh, v.mv])).rows).toEqual([]);
});
it.each([['a negative amount', { sen: -5 }], ['an unknown kind', { item_kind: 'x' }], ['a very long id', { movement_id: 'x'.repeat(500) }], ['no record', { record_id: null }]])('refuses a link with %s', async (_, bad) => {
  const s = await source();
  Object.assign(s.rows.books_links!.find((l) => l.movement_id), bad);
  const { shop, result } = await load(s.rows).catch((e) => ({ shop: null, result: { ok: false, problem: e.message } }));
  expect(result.ok).toBe(false);
  if (shop) expect((await db.query('select 1 from books_links where shop_id = $1', [shop])).rows).toEqual([]);
});
