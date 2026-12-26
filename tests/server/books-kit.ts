// Shared by the bookkeeping tests: the back-office calls, and a shop with a shift, stock and a member.
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { as, DEFAULT_SHOP } from './harness';
import { push, seedPushServer, type Json } from './fixtures';

export interface BooksShop { db: PGlite; owner: string; t1: string; t2: string }

export const DAY = 86_400_000;
/** A moment so many days ago (noon in Malaysia, so the day is never in doubt). */
export const ago = (days: number): string => {
  const d = new Date(Date.now() + 8 * 3_600_000 - days * DAY);
  return `${d.toISOString().slice(0, 10)}T04:00:00.000Z`;
};
export const dayOf = (days: number): string => ago(days).slice(0, 10);

export async function booksShop(db: PGlite): Promise<BooksShop> {
  const users = await seedPushServer(db);
  await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
  await push(db, users.t1, 'sync_push_shift', {
    action_id: randomUUID(),
    shift: { id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 10000, closed_at: null,
             closed_by: null, counted_cash_sen: null, expected_cash_sen: null, edited_by: null },
  });
  return { db, ...users };
}

export const closeFixtureShift = (s: BooksShop) => s.db.exec(`set session_replication_role = replica;
  update shifts set closed_at = opened_at + interval '1 hour', closed_by = 'stf1', counted_cash_sen = 10000, expected_cash_sen = 10000 where id = 'sh1';
  set session_replication_role = origin`);

export const write = (s: BooksShop, p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_books_write', p);
export const read = (s: BooksShop, p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_books', p);
export const enable = (s: BooksShop, days = 90) => write(s, { op: 'enable', start_date: dayOf(days) });

/** Posts until nothing is waiting; returns how many failed. */
export async function postAll(s: BooksShop): Promise<number> {
  let failed = 0;
  for (let i = 0; i < 100; i += 1) {
    const r = await write(s, { op: 'refresh' });
    failed += r.failed;
    if (r.remaining === 0 || r.posted === 0) return failed;
  }
  throw new Error('the books never caught up');
}

export const q = async <T = any>(s: BooksShop, sql: string, params: unknown[] = []) => (await s.db.query<T>(sql, params)).rows;

/** Balance (debits less credits) of a system account. */
export async function balance(s: BooksShop, key: string): Promise<number> {
  const r = await q<{ n: string }>(s, `select coalesce(sum(l.debit_sen - l.credit_sen), 0) as n from journal_lines l
    join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id where a.shop_id = $1 and a.system_key = $2`, [DEFAULT_SHOP, key]);
  return Number(r[0]!.n);
}

/** Entries that do not balance, or have fewer than two lines (there must be none). */
export const unbalanced = (s: BooksShop) => q(s, `select e.id from journal_entries e left join journal_lines l on l.shop_id = e.shop_id and l.entry_id = e.id
  group by e.id having count(l.id) < 2 or coalesce(sum(l.debit_sen), 0) <> coalesce(sum(l.credit_sen), 0)`);

export const accountId = async (s: BooksShop, key: string) =>
  (await q<{ id: string }>(s, `select id from books_accounts where shop_id = $1 and system_key = $2`, [DEFAULT_SHOP, key]))[0]!.id;

export { as, DEFAULT_SHOP, push, randomUUID };
export type { Json };
