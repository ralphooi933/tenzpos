// Who can read and change drawer records, and for which shop.
import { beforeEach, describe, expect, it } from 'vitest';
import { limit, manager } from './books-ap-kit';
import { addShop, addUser } from './harness';
import { at, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, rid, setup } from './books-drawer-kit';

const k = setup();
beforeEach(async () => { await k.begin(); });
const shifts = (u: string) => push(k.s.db, u, 'bo_money', { op: 'shifts' }) as any;
const eventShop = async (shop: string) => {
  await k.s.db.query('delete from app.books_entitlements where shop_id = $1', [shop]);
  await k.replica(`insert into settings (id, shop_id, edition) select 'settings', '${shop}', 'event' where not exists (select 1 from settings where shop_id = '${shop}'); update settings set edition = 'event' where shop_id = '${shop}'`);
};

describe('an event shop without the add-on', () => {
  it('its owner and a manager with bookkeeping read its own closings; nobody else does, and no other ledger opens', async () => {
    await k.shift('a', 'T1', at(5, 9), 1000, at(5, 21), 5000, 5000);
    const other = await addShop(k.s.db); const stranger = await addUser(k.s.db, 'owner', undefined, other);
    await eventShop(DEFAULT_SHOP); await eventShop(other);
    expect((await shifts(k.s.owner)).rows.map((x: any) => x.id)).toEqual(['a']);
    expect((await shifts(stranger)).rows).toEqual([]);
    const m = await manager(k.s); await limit(k.s, m, ['bookkeeping']); expect((await shifts(m)).rows).toHaveLength(1);
    await limit(k.s, m, ['settings', 'reports']); await expect(shifts(m)).rejects.toThrow(/no permission/);
    await expect(shifts(k.s.t1)).rejects.toThrow(/not owner|no permission/);
    await expect(push(k.s.db, null as never, 'bo_money', { op: 'shifts' })).rejects.toThrow(/permission denied|not owner/);
    for (const p of [{ op: 'cashbook', pot: 'cash', from: dayOf(9), to: dayOf(0) }, { op: 'moves', from: dayOf(9), to: dayOf(0) }, { op: 'recurring' }, { op: 'expenses', from: dayOf(9), to: dayOf(0) }])
      await expect(k.look(p)).rejects.toThrow(/not part of this shop's plan/);
    // And a cost cannot name another shop's closing, nor a move be written at all.
    await k.replica(`insert into shifts (shop_id, id, device_id, outlet_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
      select '${other}', 'theirs', 'X', id, now() - interval '2 days', 'x', 0, now() - interval '1 day', 'x', 90000, 90000 from outlets where shop_id = '${other}'`);
    expect((await shifts(k.s.owner)).rows).toHaveLength(1);
    await k.replica(`insert into events (id, shop_id, device_id, name, starts_on, ends_on, status, started_at, ended_at) values ('ev', '${DEFAULT_SHOP}', 'T1', 'Bazaar', '${dayOf(5)}', '${dayOf(5)}', 'ended', now(), now())`);
    await expect(k.expense({ event_id: 'ev', after_shift_id: 'theirs' })).rejects.toThrow(/rejected/);
    await k.expense({ event_id: 'ev', after_shift_id: 'a' });
    await expect(k.move({ from: 'cash', to: 'owner', after_shift_id: 'a' })).rejects.toThrow(/plan/);
    await k.replica(`update shops set trial_ends_at = now() - interval '90 days' where id = '${DEFAULT_SHOP}'`);
    await expect(k.expense({ event_id: 'ev', after_shift_id: 'a' })).rejects.toThrow(/shop_read_only/);
  });
});

describe('"I did not give it back"', () => {
  it('needs the right shop, the permission, the cancel\'s second person and the accountant for money from before the books', async () => {
    await enable(k.s, 5);
    const c = await k.customer();
    const { id } = await k.ar({ op: 'receipt', customer_id: c, ...rid(), method: 'cash', allocations: [], date: dayOf(8), amount_sen: 5000 });
    const call = (u: string, receipt_id: unknown = id) => k.ar({ op: 'receipt_not_returned', receipt_id }, u);
    await expect(call(k.s.owner)).rejects.toThrow(/no such cancelled/);
    await k.ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', handed_back: true });
    const other = await addShop(k.s.db); const stranger = await addUser(k.s.db, 'owner', undefined, other);
    await k.s.db.query('insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing', [other]);
    await expect(call(stranger)).rejects.toThrow(/rejected/);
    const m = await manager(k.s); await limit(k.s, m, ['bookkeeping']); await expect(call(m)).rejects.toThrow(/owner or the accountant/);
    await limit(k.s, m, ['settings']); await expect(call(m)).rejects.toThrow(/no permission/);
    await expect(call(k.s.t1)).rejects.toThrow(/rejected/);
    for (const bad of [null, 5, '', 'x', { a: 1 }, "'; drop table shifts"]) await expect(call(k.s.owner, bad)).rejects.toThrow(/rejected/);
    // The document itself stays closed to any other change.
    await expect(k.s.db.query(`update ar_receipts set amount_sen = 1 where id = $1`, [id])).rejects.toThrow(/never edited/);
    await expect(k.s.db.query(`update ar_receipts set handed_back = false, amount_sen = 1 where id = $1`, [id])).rejects.toThrow(/never edited/);
    await call(k.s.owner);
    await expect(k.s.db.query(`update ar_receipts set handed_back = true where id = $1`, [id])).rejects.toThrow(/never edited/);
  });
});

describe('the functions themselves', () => {
  it('private ones are closed to every API role, with a fixed search path', async () => {
    const rows = await q(k.s, `select p.proname as f, coalesce(array_to_string(p.proconfig, ','), '') as cfg, has_function_privilege('anon', p.oid, 'execute') as anon,
        has_function_privilege('authenticated', p.oid, 'execute') as auth
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname in ('books_shift_moved', 'books_shift_end', 'books_after_sen', 'books_after',
        'books_cash_before', 'books_shift_gaps', 'books_gap_booked', 'books_pending_shift_gap', 'books_post_shift_gap', 'books_till_items', 'books_live_links', 'books_items', 'books_link', 'b5_drawer', 'b5_shifts')`);
    expect(rows).toHaveLength(15);
    for (const r of rows) expect(r).toMatchObject({ anon: false, auth: false, cfg: expect.stringContaining('search_path=pg_catalog') });
  });
  it('malformed closings and links are refused politely', async () => {
    await enable(k.s, 20); await k.shift('a', 'T1', at(5, 9), 1000, at(5, 21), 5000, 5000);
    for (const after_shift_id of [5, {}, [], 'x'.repeat(101), 'nothere', "a' or '1'='1"]) await expect(k.expense({ after_shift_id })).rejects.toThrow(/rejected/);
    for (const link of [5, [], 'x', { kind: 'gap', id: 'a' }, { kind: 'zzz', id: 'a' }, { kind: 'cash' }]) await expect(k.expense({ link })).rejects.toThrow(/rejected/);
    await k.expense({ after_shift_id: 'a', link: { kind: 'count', id: 'a' } }).catch(() => undefined);
    expect(await q(k.s, 'select 1 from books_links')).toEqual([]); // after closing wins: no till record is named
  });
});
void randomUUID;
