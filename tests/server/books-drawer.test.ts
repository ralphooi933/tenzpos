// Only the till moves the books' drawer cash. What the back office writes down says what the money was for, so it is never
// counted twice and never refused for want of a till record. (The findings of the third attack on the books, one by one; the
// whole rule against money simulated by hand is in books-cash-random.test.ts.)
import { beforeEach, describe, expect, it } from 'vitest';
import { shiftAction } from './fixtures';
import { ago, booksShop, closeFixtureShift, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, unbalanced, write, type BooksShop, type Json } from './books-kit';
import { bill, limit, manager, pay, supplier } from './books-ap-kit';
import { bal, calls } from './books-refix-kit';
import { sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
// The fixture's shift is closed before any start used here: left open it would run over the start, and its float would be
// part of the books' cash (books-drawer-start.test.ts).
beforeEach(async () => { s = await booksShop(server()); await closeFixtureShift(s); });
const { money, look, ar, asset, till } = calls(() => s);
const rid = () => ({ request_id: randomUUID() });
/** A shift closed so many days ago, on its till. */
const close = (id: string, days: number, float: number, expected: number, counted: number, base?: number, device = 'T1') =>
  push(s.db, device === 'T1' ? s.t1 : s.t2, 'sync_push_shift', shiftAction({ id, device_id: device, opened_at: ago(days), opened_by: 'stf1', opening_float_sen: float,
    closed_at: ago(days).replace('T04', 'T12'), closed_by: 'stf1', counted_cash_sen: counted, expected_cash_sen: expected, edited_by: base ? 'own1' : null }, base));
const customer = async () => (await ar({ op: 'customer_save', ...rid(), name: 'Maju', terms_days: 30 })).id as string;
const receipt = (c: string, over: Json = {}) =>
  ar({ op: 'receipt', ...rid(), customer_id: c, date: dayOf(1), method: 'cash', amount_sen: 5000, allocations: [], ...over });
const cancel = (id: string, over: Json = {}) => ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', ...over });
const expense = (over: Json = {}, user = s.owner) =>
  money({ op: 'expense_add', ...rid(), date: dayOf(1), amount_sen: 3000, category: 'supplies', paid_from: 'drawer', ...over }, user);
const move = (over: Json, user = s.owner) => money({ op: 'move_add', ...rid(), date: dayOf(1), amount_sen: 5000, ...over }, user);
const mixer = async () => (await asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(9), cost_sen: 5000, residual_sen: 0, life_months: 12, paid_from: 'bank' })).id as string;
const noShifts = () => s.db.exec(`set session_replication_role = replica; delete from shifts; set session_replication_role = origin`);
const items = async () => (await look({ op: 'drawer' })).items.map((i: any) => [i.kind, i.id, i.sen, i.openSen]);
/** What the books hold as packaging and supplies, the category of every expense here. */
const supplies = async () => Number((await q<{ n: string }>(s, `select coalesce(sum(l.debit_sen - l.credit_sen), 0) as n from journal_lines l
  join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id where a.code = '6070'`))[0]!.n);
const books = async (...keys: string[]) => {
  await postAll(s);
  expect(await unbalanced(s)).toEqual([]);
  return bal(s, ...keys);
};

describe('saying what drawer money was', () => {
  it('leaves the books cash to the till; the link only shortens the list', async () => {
    await enable(s, 60);
    await till('out1', 'cash_out', 3000, 1);
    expect(await books('cash', 'drawer_open')).toEqual({ cash: -3000, drawer_open: 3000 });
    const e = await expense();
    // Not named yet: it cancels in the books all the same, and the till record stays on the list.
    expect([await books('cash', 'drawer_open'), await supplies()]).toEqual([{ cash: -3000, drawer_open: 0 }, 3000]);
    expect(await items()).toEqual([['cash', 'out1', -3000, 3000]]);
    await money({ op: 'link', record_kind: 'expense', record_id: e.id, link: { kind: 'cash', id: 'out1' } });
    expect(await items()).toEqual([]);
    const sorted = (await look({ op: 'drawer' })).sorted;
    await money({ op: 'unlink', id: sorted[0].id });
    expect(await items()).toEqual([['cash', 'out1', -3000, 3000]]);
    await money({ op: 'link', record_kind: 'left', record_id: null, link: { kind: 'cash', id: 'out1' } });
    expect(await items()).toEqual([]);
    expect(await books('cash', 'drawer_open')).toEqual({ cash: -3000, drawer_open: 0 });
  });
  it('one cash-in can be two customers\' payments, and a cancelled record frees its part', async () => {
    await enable(s, 60);
    const c = await customer();
    await till('in1', 'cash_in', 8000, 1);
    await receipt(c, { link: { kind: 'cash', id: 'in1' } });
    const second = await receipt(c, { amount_sen: 3000, link: { kind: 'cash', id: 'in1' } });
    expect(await items()).toEqual([]);
    expect(await books('cash', 'drawer_open', 'customer_advances')).toEqual({ cash: 8000, drawer_open: 0, customer_advances: -8000 });
    await cancel(second.id);
    expect(await items()).toEqual([['cash', 'in1', 8000, 3000]]);
    expect(await books('cash', 'drawer_open', 'customer_advances')).toEqual({ cash: 8000, drawer_open: -3000, customer_advances: -5000 });
  });
  it('money in and money out in one shift, neither typed at the till, are both saved', async () => {
    await enable(s, 60);
    await close('a', 1, 0, 10000, 12000);
    await receipt(await customer(), { link: { kind: 'count', id: 'a' } });
    await expense();
    expect(await books('cash', 'drawer_open', 'customer_advances')).toEqual({ cash: 2000, drawer_open: 0, customer_advances: -5000 });
  });
  it('refuses only a till record that is not there or went the other way', async () => {
    await enable(s, 60);
    await till('in1', 'cash_in', 5000, 1);
    await expect(expense({ link: { kind: 'cash', id: 'in1' } })).rejects.toThrow(/put into the drawer/);
    await expect(expense({ link: { kind: 'cash', id: 'nope' } })).rejects.toThrow(/not there/);
  });
});

describe('store credit top-ups', () => {
  it('one paid at a till moves cash; one written at the back office does not', async () => {
    await enable(s, 60);
    await push(s.db, s.t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'Mei' } });
    await push(s.db, s.t1, 'sync_push_member_topup', { action_id: randomUUID(),
      topup: { id: 'tp1', device_id: 'T1', request_id: 'rq1', member_id: 'm1', amount_sen: 700, method: 'cash', note: '' } });
    await s.db.query(`insert into credit_ledger (id, member_id, request_id, kind, amount_sen, method) values ('bo1', 'm1', 'bo1', 'topup', 300, 'cash')`);
    // The seeded till is from before the start: no float here.
    expect(await books('cash', 'drawer_open', 'store_credit')).toEqual({ cash: 700, drawer_open: 300, store_credit: -1000 });
  });
});

describe('before the till, and before the books', () => {
  it('a record from before the shop first used the till is booked straight to cash', async () => {
    await noShifts();
    await enable(s, 30);
    await expense({ date: dayOf(20) });
    expect(await books('cash', 'drawer_open')).toEqual({ cash: -3000, drawer_open: 0 });
    await close('a', 10, 10000, 10000, 10000);
    await expense({ date: dayOf(20) });
    // The float the first shift opened with, against what the books had by then.
    // With one outlet, that first difference is in the opening cash, not money gone from the drawer.
    expect(await books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 10000, drawer_open: 0, opening_difference: -16000 });
  });
  it('a till record that arrives for an earlier day books such a record again', async () => {
    await noShifts();
    await enable(s, 30);
    await expense({ date: dayOf(5) });
    expect(await books('cash', 'drawer_open')).toEqual({ cash: -3000, drawer_open: 0 });
    await close('a', 10, 0, 0, 0);
    expect(await books('cash', 'drawer_open')).toEqual({ cash: 0, drawer_open: -3000 });
  });
  it('nothing blocks moving the start, and the list offers nothing from before it', async () => {
    await enable(s, 10);
    const r = await receipt(await customer(), { date: dayOf(20) });
    await expense({ date: dayOf(20) });
    await till('old', 'cash_out', 5000, 12);
    await cancel(r.id, { handed_back: true });
    expect(await items()).not.toContainEqual(['cash', 'old', -5000, 5000]);
    await enable(s, 30);
    expect(await books('opening_difference', 'customer_advances')).toEqual({ opening_difference: 0, customer_advances: 0 });
    expect(await items()).toContainEqual(['cash', 'old', -5000, 5000]);
  });
  it.each([['from the drawer', false], ['kept apart', true]])('cancelling cash from before the start as a mistake moves no cash (%s)', async (_, apart) => {
    await enable(s, 10);
    const r = await receipt(await customer(), { date: dayOf(20), kept_apart: apart });
    await write(s, { op: 'opening', amounts: { cash: 15000 } });
    await cancel(r.id);
    expect(await books('cash', 'petty_cash')).toEqual({ cash: 15000, petty_cash: 0 });
  });
  it('handed back, it leaves the drawer, or the petty cash it was kept in', async () => {
    await noShifts();
    await enable(s, 10);
    const c = await customer();
    const drawer = await receipt(c, { date: dayOf(20) });
    const apart = await receipt(c, { date: dayOf(20), kept_apart: true });
    await cancel(drawer.id, { handed_back: true });
    await cancel(apart.id, { handed_back: true });
    expect(await books('cash', 'petty_cash', 'opening_difference')).toEqual({ cash: -5000, petty_cash: -5000, opening_difference: 10000 });
  });
  it('money that belongs to before the books can be said so', async () => {
    await enable(s, 10);
    await till('out1', 'cash_out', 5000, 2);
    await move({ from: 'cash', to: 'opening', date: dayOf(2), link: { kind: 'cash', id: 'out1' } });
    expect(await items()).toEqual([]);
    expect(await books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: -5000, drawer_open: 0, opening_difference: 5000 });
  });
});

describe('after closing and between shifts', () => {
  beforeEach(async () => {
    await noShifts();
    await enable(s, 60);
    await close('a', 3, 0, 0, 50000);
  });
  it('cash that left the drawer between two shifts shows, and can be written down as taken after closing', async () => {
    await close('b', 2, 10000, 10000, 10000);
    expect(await books('cash')).toEqual({ cash: 10000 });
    expect(await items()).toContainEqual(['gap', 'b', -40000, 40000]);
    await move({ from: 'cash', to: 'owner', amount_sen: 30000, after_shift_id: 'a' });
    await move({ from: 'cash', to: 'petty', amount_sen: 10000, after_shift_id: 'a' });
    expect(await books('cash', 'drawer_open', 'petty_cash')).toEqual({ cash: 10000, drawer_open: -50000, petty_cash: 10000 });
    expect((await items()).filter((i: any[]) => i[0] === 'gap')).toEqual([]);
  });
  it('works when no shift follows, and is limited to what that count held', async () => {
    await move({ from: 'cash', to: 'bank', amount_sen: 40000, after_shift_id: 'a' });
    await expect(move({ from: 'cash', to: 'bank', amount_sen: 10001, after_shift_id: 'a' })).rejects.toThrow(/only RM 100\.00 was left/);
    await expect(move({ from: 'cash', to: 'bank', amount_sen: 100, after_shift_id: 'a', date: dayOf(4) })).rejects.toThrow(/closed/);
    expect(await books('cash', 'bank')).toEqual({ cash: 10000, bank: 40000 });
    expect((await look({ op: 'shifts' })).rows[0]).toMatchObject({ id: 'a', leftSen: 10000, suggestSen: 10000 });
  });
  it('another outlet\'s first float can have come out of this drawer', async () => {
    await s.db.query(`insert into outlets (shop_id, name, code) values ($1, 'Two', 'TWO')`, [DEFAULT_SHOP]);
    await s.db.exec(`set session_replication_role = replica; delete from device_outlet_assignments where device_id = 'T2';
      insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
      select shop_id, 'T2', id, 'epoch', 'epoch' from outlets where code = 'TWO'; set session_replication_role = origin`);
    await close('b', 2, 20000, 20000, 20000, undefined, 'T2');
    expect(await items()).toContainEqual(['gap', 'b', 20000, 20000]);
    await move({ from: 'cash', to: 'cash', amount_sen: 20000, after_shift_id: 'a', date: dayOf(2), link: { kind: 'gap', id: 'b' } });
    expect((await items()).filter((i: any[]) => i[0] === 'gap' && i[1] === 'b')).toEqual([]);
    expect(await books('cash')).toEqual({ cash: 50000 });
  });
  it('a count corrected afterwards moves only the books cash, never into "amounts to check"', async () => {
    const x = await mixer();
    await asset({ op: 'asset_dispose', id: x, date: dayOf(2), proceeds_sen: 5000, proceeds_to: 'cash' });
    await postAll(s);
    await close('a', 3, 0, 0, 10000, 1);
    expect(await books('cash', 'suspense')).toEqual({ cash: 10000, suspense: 0 });
    await asset({ op: 'asset_undispose', id: x, reason: 'typed by mistake' });
    expect(await books('cash', 'suspense', 'drawer_open')).toEqual({ cash: 10000, suspense: 0, drawer_open: -10000 });
  });
  it('history clean-up does not book the change before the oldest shift again', async () => {
    await close('b', 2, 10000, 10000, 10000);
    await postAll(s);
    await s.db.query(`select app.books_before_cleanup($1, $2)`, [DEFAULT_SHOP, dayOf(2)]);
    await s.db.exec(`set session_replication_role = replica; delete from shifts where id = 'a'; set session_replication_role = origin`);
    expect(await books('cash')).toEqual({ cash: 10000 });
  });
});

describe('every screen that pays from the drawer', () => {
  it('saves with no till record and no shortage: supplier, equipment, expense', async () => {
    await enable(s, 60);
    const sup = await supplier(s);
    const b = await bill(s, sup, 5000);
    await pay(s, sup, [[b, 5000]], { method: 'cash_drawer', date: dayOf(1) });
    await asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(1), cost_sen: 5000, residual_sen: 0, life_months: 12, paid_from: 'cash' });
    await expense();
    expect(await books('cash', 'drawer_open', 'payables')).toEqual({ cash: 0, drawer_open: -13000, payables: 0 });
  });
  it('an event shop without the add-on writes down a cost, and it is counted once after buying it', async () => {
    await s.db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [DEFAULT_SHOP]);
    await s.db.query(`update settings set edition = 'event' where shop_id = $1`, [DEFAULT_SHOP]);
    await s.db.query(`insert into events (id, shop_id, device_id, name, starts_on, ends_on, status, started_at, ended_at) values ('ev1', $1, 'T1', 'Bazaar', $2, $2, 'ended', now(), now())`, [DEFAULT_SHOP, dayOf(5)]);
    await s.db.query(`delete from app.books_entitlements`);
    await close('a', 5, 10000, 10000, 7000);
    await expense({ date: dayOf(5), event_id: 'ev1', link: { kind: 'count', id: 'a' } });
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [DEFAULT_SHOP]);
    await enable(s, 30);
    expect([await books('suspense'), await supplies()]).toEqual([{ suspense: 0 }, 3000]);
  });
});

describe('who may do what', () => {
  it('owner money and money from before the books need the owner or accountant; others are refused altogether', async () => {
    await enable(s, 10);
    await till('out1', 'cash_out', 5000, 2);
    const m = await manager(s);
    await limit(s, m, ['bookkeeping']);
    await expect(move({ from: 'cash', to: 'opening' }, m)).rejects.toThrow(/owner or the accountant/);
    await expect(move({ from: 'cash', to: 'owner' }, m)).rejects.toThrow(/owner or the accountant/);
    await limit(s, m, ['reports']);
    for (const user of [m, s.t1]) {
      await expect(money({ op: 'link', record_kind: 'left', record_id: null, link: { kind: 'cash', id: 'out1' } }, user)).rejects.toThrow();
      await expect(look({ op: 'drawer' }, user)).rejects.toThrow();
    }
  });
  it('another shop\'s till records and shifts are not found', async () => {
    await enable(s, 60);
    await till('out1', 'cash_out', 5000, 1);
    await close('a', 1, 0, 0, 15000);
    const other = randomUUID();
    await s.db.exec(`set session_replication_role = replica`);
    await s.db.query(`insert into shops (id, name) values ($1, 'Other')`, [other]);
    await s.db.query(`update cash_movements set shop_id = $1 where id = 'out1'`, [other]);
    await s.db.query(`update shifts set shop_id = $1 where id = 'a'`, [other]);
    await s.db.exec(`set session_replication_role = origin`);
    await expect(expense({ link: { kind: 'cash', id: 'out1' } })).rejects.toThrow(/not there/);
    await expect(expense({ after_shift_id: 'a' })).rejects.toThrow(/has been closed/);
  });
  it('the private functions are closed, with a fixed search_path', async () => {
    const rows = await q<any>(s, `select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        coalesce(array_to_string(p.proconfig, ','), '') as cfg
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname in ('books_till_day', 'books_drawer_key', 'books_office_key',
        'books_shift_end', 'books_after_sen', 'books_after', 'books_cash_before', 'books_shift_gaps', 'books_gap_booked', 'books_pending_shift_gap', 'books_post_shift_gap',
        'books_pending_drawer_redo', 'books_post_drawer_redo', 'books_records', 'books_items', 'books_link')`);
    expect(rows).toHaveLength(16);
    expect(rows.filter((r) => r.anon || r.auth || !/search_path/.test(r.cfg))).toEqual([]);
  });
});
