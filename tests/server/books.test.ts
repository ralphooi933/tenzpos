// The journal engine, what each POS event books, months, the back-office calls and the books through the life of a shop.
import { beforeEach, describe, expect, it } from 'vitest';
import { cashAction, refundAction, saleAction, shiftAction, purgeProof } from './fixtures';
import {
  accountId, ago, as, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop,
} from './books-kit';
import { addShop, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  // These work out what each event books: the seeded till starts empty, so there is no float to explain.
  // (As the seed, not as a change a tablet would have to pull.)
  await s.db.exec(`set session_replication_role = replica; update shifts set opening_float_sen = 0 where id = 'sh1'; set session_replication_role = origin`);
});

const entries = (source?: string) =>
  q(s, `select * from journal_entries where $1::text is null or source_type = $1 order by entry_no`, [source ?? null]);
const sale = (id: string, days = 5, over: Record<string, unknown> = {}) =>
  push(s.db, s.t1, 'sync_push_sale', saleAction(id, { created_at: ago(days), ...over }));
const lastMonth = () => {
  const d = new Date(`${dayOf(0).slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
};
/** Days back to the middle of last month. */
const midLastMonth = () => Math.round((Date.parse(dayOf(0)) - Date.parse(`${lastMonth().slice(0, 7)}-15`)) / 86_400_000);

describe('switching on and off', () => {
  it('posts nothing while off, and fills in from the chosen start date when switched on', async () => {
    await sale('old', 40);
    await sale('new', 5);
    expect(await entries()).toEqual([]);
    expect(await read(s, { op: 'status' })).toMatchObject({ available: true, setUp: false, enabled: false });
    await expect(write(s, { op: 'refresh' })).rejects.toThrow(/not set up/);
    await enable(s, 10);
    await postAll(s);
    expect((await entries('sale')).map((e) => e.source_id)).toEqual(['new']);
    // The start date can move earlier, which fills in more; not later once there are entries.
    await write(s, { op: 'enable', start_date: dayOf(60) });
    await postAll(s);
    expect((await entries('sale')).map((e) => e.source_id).sort()).toEqual(['new', 'old']);
    await expect(write(s, { op: 'enable', start_date: dayOf(2) })).rejects.toThrow(/only move earlier/);
  });

  it('records nothing while switched off and catches up afterwards', async () => {
    await enable(s);
    await write(s, { op: 'disable' });
    await sale('s1');
    expect(await write(s, { op: 'refresh' })).toMatchObject({ posted: 0 });
    expect(await entries()).toEqual([]);
    await write(s, { op: 'enable' });
    await postAll(s);
    expect((await entries('sale')).length).toBe(1);
  });

  it('needs the add-on on a hosted server; Solo and self-hosted have it', async () => {
    await s.db.query(`delete from app.books_entitlements`);
    expect(await read(s, { op: 'status' })).toMatchObject({ available: false });
    await expect(enable(s)).rejects.toThrow(/not part of this shop's plan/);
    await s.db.query(`update shops set plan = 'selfhost' where id = $1`, [DEFAULT_SHOP]);
    expect((await enable(s)).enabled).toBe(true);
    // Taken away again: nothing more is posted, what is there stays readable.
    await sale('s1');
    await postAll(s);
    await s.db.query(`update shops set plan = 'trial' where id = $1`, [DEFAULT_SHOP]);
    await sale('s2');
    await s.db.query(`select app.books_post($1)`, [DEFAULT_SHOP]);
    expect((await entries('sale')).length).toBe(1);
    expect((await read(s, { op: 'trial', from: dayOf(90), to: dayOf(0) })).rows.length).toBeGreaterThan(20);
  });

  it('a lapsed shop reads but does not post', async () => {
    await enable(s);
    await sale('s1');
    await postAll(s);
    await s.db.query(`update shops set trial_ends_at = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    expect((await read(s, { op: 'entries', from: dayOf(90), to: dayOf(0) })).rows).toHaveLength(1);
    await expect(write(s, { op: 'refresh' })).rejects.toThrow();
    await s.db.exec('call app.books_post_job(30, 100)');
    expect((await entries()).length).toBe(1);
  });
});

describe('the ledger', () => {
  beforeEach(async () => {
    await enable(s);
    await sale('s1');
    await postAll(s);
  });

  it('cannot be changed or deleted, not even by the database owner', async () => {
    await expect(s.db.query(`update journal_entries set memo = 'x'`)).rejects.toThrow(/never edited/);
    await expect(s.db.query(`delete from journal_entries`)).rejects.toThrow(/never edited/);
    await expect(s.db.query(`update journal_lines set debit_sen = debit_sen + 1 where debit_sen > 0`)).rejects.toThrow(/never edited/);
    await expect(s.db.query(`delete from journal_lines`)).rejects.toThrow(/never edited/);
    const e = (await entries())[0]!;
    await expect(s.db.query(`insert into journal_lines (shop_id, entry_id, line_no, account_id, debit_sen, credit_sen)
      values ($1, $2, 90, $3, 100, 0)`, [DEFAULT_SHOP, e.id, await accountId(s, 'cash')])).rejects.toThrow();
  });

  it('refuses an entry that does not balance, whoever writes it', async () => {
    const id = randomUUID();
    const cash = await accountId(s, 'cash');
    await expect(s.db.transaction(async (tx) => {
      await tx.query(`insert into journal_entries (shop_id, id, entry_no, entry_date, source_date, late, source_type, source_id, memo, posted_by_label)
        values ($1, $2, 999, $3, $3, false, 'manual', 'x', '', 't')`, [DEFAULT_SHOP, id, dayOf(1)]);
      await tx.query(`insert into journal_lines (shop_id, entry_id, line_no, account_id, debit_sen, credit_sen) values ($1, $2, 1, $3, 100, 0)`,
        [DEFAULT_SHOP, id, cash]);
    })).rejects.toThrow(/balance/);
    await expect(s.db.query(`select app.books_add_entry($1, $2, 'manual', 'y', '', '[{"key":"cash","sen":5},{"key":"bank","sen":-4}]')`,
      [DEFAULT_SHOP, dayOf(1)])).rejects.toThrow(/does not balance/);
    expect(await unbalanced(s)).toEqual([]);
  });

  it('never posts the same source twice', async () => {
    const e = (await entries())[0]!;
    const again = await q(s, `select app.books_add_entry($1, $2, 'sale', 's1', '', '[{"key":"cash","sen":5},{"key":"bank","sen":-5}]') as id`,
      [DEFAULT_SHOP, dayOf(1)]);
    expect(again[0].id).toBe(e.id);
    expect((await entries()).length).toBe(1);
  });

  it('gives signed-in people and tablets no direct access', async () => {
    for (const table of ['books_settings', 'books_accounts', 'journal_entries', 'journal_lines', 'books_period_events', 'books_errors', 'books_skipped']) {
      await expect(as(s.db, s.owner, (tx) => tx.query(`delete from ${table}`)), table).rejects.toThrow(/permission denied/);
      await expect(as(s.db, s.owner, (tx) => tx.query(`insert into ${table} default values`)), table).rejects.toThrow(/permission denied/);
    }
    await expect(read(s, { op: 'status' }, s.t1)).rejects.toThrow();
    await expect(write(s, { op: 'refresh' }, s.t1)).rejects.toThrow();
  });

  it('keeps one shop out of another', async () => {
    const other = await addShop(s.db);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [other]);
    const them = await addUser(s.db, 'owner', undefined, other);
    await write(s, { op: 'enable', start_date: dayOf(30) }, them);
    expect((await read(s, { op: 'entries', from: dayOf(90), to: dayOf(0) }, them)).rows).toEqual([]);
    await expect(read(s, { op: 'account', account: await accountId(s, 'cash'), from: dayOf(90), to: dayOf(0) }, them)).rejects.toThrow(/no such account/);
    await expect(as(s.db, them, (tx) => tx.query(`select * from journal_entries`))).rejects.toThrow(/permission denied/);
  });
});

describe('what each event books', () => {
  beforeEach(async () => {
    await enable(s);
  });

  it('a sale with a refund of one unit', async () => {
    await sale('s1');
    await push(s.db, s.t1, 'sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]], { created_at: ago(4) }));
    await postAll(s);
    expect(await balance(s, 'cash')).toBe(900 - 450);
    expect(await balance(s, 'sales')).toBe(-900);
    expect(await balance(s, 'refunds')).toBe(450);
    expect(await balance(s, 'cogs')).toBe(400 - 200);
    expect(await balance(s, 'inventory')).toBe(-400 + 200);
  });

  it('stock received, thrown away and adjusted', async () => {
    for (const [id, type, qty, days] of [['a', 'supplier_in', 10, 3], ['b', 'disposal', -2, 2], ['c', 'adjustment', -1, 1]] as const) {
      await s.db.query(`insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id)
        values ($1, 'T1', 'v1', $2, $3, 200, $4, 'stf1')`, [id, type, qty, ago(days)]);
    }
    await postAll(s);
    expect(await balance(s, 'inventory')).toBe(2000 - 400 - 200);
    expect(await balance(s, 'grni')).toBe(-2000);
    expect(await balance(s, 'wastage')).toBe(400);
    expect(await balance(s, 'stock_adjust')).toBe(200);
  });

  it('cash in and out, and a till count the owner later corrects', async () => {
    await push(s.db, s.t1, 'sync_push_cash', cashAction('c1', { sen: 500, created_at: ago(3) }));
    const shift = { id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 0, closed_at: ago(2),
      closed_by: 'stf1', counted_cash_sen: 9800, expected_cash_sen: 10000, edited_by: null };
    await push(s.db, s.t1, 'sync_push_shift', shiftAction(shift, 1));
    await postAll(s);
    // The RM5 taken out and the RM2 short count wait in one account for an explanation.
    expect(await balance(s, 'drawer_open')).toBe(500 + 200);
    await s.db.query(`update shifts set counted_cash_sen = 9950 where id = 'sh1'`);
    await postAll(s);
    expect(await balance(s, 'drawer_open')).toBe(500 + 50);
    expect((await entries('shift')).map((e) => e.source_id)).toEqual(['sh1', 'sh1#2']);
    await s.db.query(`update shifts set counted_cash_sen = 10000 where id = 'sh1'`);
    await postAll(s);
    expect(await balance(s, 'drawer_open')).toBe(500);
    expect(await write(s, { op: 'refresh' })).toMatchObject({ posted: 0, remaining: 0 });
  });

  it('store credit top-ups and adjustments, and deposits taken, used, given back and kept', async () => {
    await push(s.db, s.t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'Mei' } });
    await push(s.db, s.t1, 'sync_push_member_topup', {
      action_id: randomUUID(),
      topup: { id: 'tp1', device_id: 'T1', request_id: 'rq1', member_id: 'm1', amount_sen: 700, method: 'cash', note: '' },
    });
    await s.db.query(`insert into credit_ledger (id, member_id, request_id, kind, amount_sen) values ('adj', 'm1', 'adj', 'adjust', 100)`);
    const res = (await q(s, `insert into reservations (id, device_id, name, at, party_size, status, outlet_id, created_at, updated_at, created_by)
      select 'res1', 'T1', 'A', now(), 2, 'booked', id, now(), now(), 'stf1' from outlets where is_default returning id, outlet_id`))[0];
    const event = (id: string, deposit: string, kind: string, sen: number, days: number) =>
      s.db.query(`insert into deposit_events (id, deposit_id, outlet_id, kind, sen, method, staff_id, device_id, created_at)
        values ($1, $2, $3, $4, $5, 'cash', 'stf1', 'T1', $6)`, [id, deposit, res.outlet_id, kind, sen, ago(days)]);
    for (const [id, sen] of [['d1', 500], ['d2', 300], ['d3', 200]] as const) {
      await s.db.query(`insert into deposits (id, reservation_id, device_id, outlet_id, sen, method, status, receipt_no, shift_id, taken_at, taken_by)
        values ($1, $2, 'T1', $3, $4, 'cash', 'held', $5, 'sh1', $6, 'stf1')`, [id, res.id, res.outlet_id, sen, `D-${id}`, ago(6)]);
      await event(`${id}:t`, id, 'taken', sen, 6);
    }
    await event('d2:r', 'd2', 'refunded', 300, 5);
    await event('d3:f', 'd3', 'forfeited', 200, 5);
    await sale('s1', 4, { deposit_id: 'd1', deposit_sen: 500, tendered_sen: 400, change_sen: 0 });
    await postAll(s);
    expect(await balance(s, 'store_credit')).toBe(-800);
    expect(await balance(s, 'goodwill')).toBe(100);
    expect(await balance(s, 'deposits')).toBe(0);
    expect(await balance(s, 'other_income')).toBe(-200);
    // cash: top-up 700, deposits 1000 in and 300 back, the sale's 400 left to pay
    expect(await balance(s, 'cash')).toBe(700 + 1000 - 300 + 400);
    expect(await q(s, 'select * from books_errors')).toEqual([]);
  });

  it('ingredients received and used', async () => {
    const outlet = (await q(s, `select id from outlets where is_default`))[0].id;
    const flour = (await push(s.db, s.owner, 'bo_ingredient_save', { name: 'Flour', base_unit: 'g', purchase_unit_size: 1000, cost_per_purchase_unit_sen: 500 })) as { id: string };
    await push(s.db, s.owner, 'bo_ingredient_move', { request_id: 'r1', ingredient_id: flour.id, outlet_id: outlet, kind: 'stock_in', qty: 2000 });
    await push(s.db, s.owner, 'bo_ingredient_move', { request_id: 'r2', ingredient_id: flour.id, outlet_id: outlet, kind: 'disposal', qty: 500, reason: 'spilt' });
    await postAll(s);
    expect(await balance(s, 'ingredients')).toBe(1000 - 250);
    expect(await balance(s, 'wastage')).toBe(250);
    expect(await unbalanced(s)).toEqual([]);
  });
});

describe('a record that cannot be booked', () => {
  it('never stops the sale; it is written down, shown and tried again', async () => {
    await enable(s);
    await s.db.exec(`create function app.zz_break() returns trigger language plpgsql as $$ begin
        if new.source_id = 'bad' then raise exception 'rejected: broken for the test'; end if; return new; end $$;
      create trigger zz_break before insert on journal_entries for each row execute function app.zz_break();`);
    expect((await sale('bad')).status).toBe('ok');
    await sale('good');
    expect(await postAll(s)).toBeGreaterThanOrEqual(1);
    expect((await entries('sale')).map((e) => e.source_id)).toEqual(['good']);
    const status = await read(s, { op: 'status' });
    expect(status).toMatchObject({ errorCount: 1, waiting: 0 });
    expect(status.errors[0]).toMatchObject({ source: 'sale', message: 'rejected: broken for the test' });
    expect((await read(s, { op: 'check', from: dayOf(30), to: dayOf(0) })).failed).toBe(1);
    await s.db.exec(`drop trigger zz_break on journal_entries`);
    await write(s, { op: 'refresh' });
    expect((await entries('sale')).length).toBe(2);
    expect(await q(s, 'select * from books_errors')).toEqual([]);
  });
});

describe('months', () => {
  it('locks a month; what arrives late is booked in the next open one and marked', async () => {
    await enable(s);
    await sale('early', midLastMonth());
    await expect(write(s, { op: 'lock', month: `${dayOf(0).slice(0, 7)}-01`, reason: 'done' })).rejects.toThrow(/after it has ended/);
    const status = await write(s, { op: 'lock', month: lastMonth(), reason: 'closed' });
    expect(status.locked).toEqual([lastMonth()]);
    expect((await entries('sale'))[0]).toMatchObject({ late: false });
    await sale('late', midLastMonth());
    await postAll(s);
    const late = (await entries('sale'))[1]!;
    expect(late.late).toBe(true);
    expect(late.entry_date.toISOString().slice(0, 7)).toBe(dayOf(0).slice(0, 7));
    expect(late.source_date.toISOString().slice(0, 7)).toBe(lastMonth().slice(0, 7));
    // The check counts by the day it happened, so it still agrees.
    const check = await read(s, { op: 'check', from: dayOf(80), to: dayOf(0) });
    expect(check.rows.filter((r: any) => r.diffSen !== 0 && r.key !== 'stock')).toEqual([]);
    await expect(write(s, { op: 'manual', request_id: 'm', date: `${lastMonth().slice(0, 7)}-02`, reason: 'x', lines: [] })).rejects.toThrow(/locked/);
    await write(s, { op: 'unlock', month: lastMonth(), reason: 'a bill was missing' });
    expect((await read(s, { op: 'status' })).locked).toEqual([]);
    expect((await q(s, 'select locked, reason from books_period_events order by seq')).map((r: any) => r.locked)).toEqual([true, false]);
    await expect(s.db.query('delete from books_period_events')).rejects.toThrow(/never edited/);
  });
});

describe('opening balances, journals and accounts', () => {
  beforeEach(async () => {
    await enable(s);
  });

  it('books the opening balances with the difference shown, and replaces them when changed', async () => {
    const r = await write(s, { op: 'opening', amounts: { cash: 10000, bank: 50000, loans: 20000, capital: 30000 } });
    expect(r.differenceSen).toBe(10000);
    expect(await balance(s, 'opening_difference')).toBe(-10000);
    await write(s, { op: 'opening', amounts: { cash: 10000, capital: 10000 } });
    expect(await balance(s, 'cash')).toBe(10000);
    expect(await balance(s, 'bank')).toBe(0);
    expect(await balance(s, 'opening_difference')).toBe(0);
    expect((await read(s, { op: 'opening' })).current).toMatchObject({ cash: 10000, capital: 10000 });
    await expect(write(s, { op: 'opening', amounts: { cash: -1 } })).rejects.toThrow(/bad amount/);
    await expect(write(s, { op: 'opening', amounts: { cash: 1.5 } })).rejects.toThrow(/bad amount/);
  });

  it('takes a manual journal with a reason, once, and reverses it', async () => {
    const lines = [{ account: await accountId(s, 'bank'), debit_sen: 100 }, { account: await accountId(s, 'capital'), credit_sen: 100 }];
    const p = { op: 'manual', request_id: 'j1', date: dayOf(2), reason: 'Owner put money in', lines };
    const a = await write(s, p);
    expect(await write(s, p)).toEqual(a);
    expect(await balance(s, 'bank')).toBe(100);
    await expect(write(s, { ...p, request_id: 'j2', reason: ' ' })).rejects.toThrow(/say why/);
    await expect(write(s, { ...p, request_id: 'j3', lines: [lines[0], { ...lines[1], credit_sen: 99 }] })).rejects.toThrow(/balance/);
    await write(s, { op: 'reverse', entry_id: a.entry, reason: 'wrong' });
    expect(await balance(s, 'bank')).toBe(0);
    await expect(write(s, { op: 'reverse', entry_id: a.entry, reason: 'again' })).rejects.toThrow(/already reversed/);
    expect(await q(s, `select 1 from audit_log where action in ('books.journal', 'books.reverse')`)).toHaveLength(2);
  });

  it('adds and renames accounts; the till accounts are locked', async () => {
    const a = await write(s, { op: 'account_add', name: 'Stall fees', type: 'expense' });
    await write(s, { op: 'account_rename', id: a.id, name: 'Market stall fees' });
    await write(s, { op: 'account_hide', id: a.id, hidden: true });
    expect((await q(s, `select name, hidden from books_accounts where id = $1`, [a.id]))[0]).toEqual({ name: 'Market stall fees', hidden: true });
    await expect(write(s, { op: 'account_rename', id: await accountId(s, 'cash'), name: 'Till' })).rejects.toThrow(/locked/);
    await expect(s.db.query(`delete from books_accounts where system_key = 'cash'`)).rejects.toThrow();
    await expect(write(s, { op: 'account_add', name: 'x', type: 'expense', code: '1000' })).rejects.toThrow(/taken/);
    await expect(write(s, { op: 'account_add', name: '', type: 'expense' })).rejects.toThrow(/name/);
  });

  it('lets a manager with the permission read and post, but only the owner or accountant write journals', async () => {
    const manager = await addUser(s.db, 'manager');
    expect((await read(s, { op: 'status' }, manager)).enabled).toBe(true);
    await write(s, { op: 'refresh' }, manager);
    await expect(write(s, { op: 'disable' }, manager)).rejects.toThrow(/only the shop owner/);
    await expect(write(s, { op: 'opening', amounts: {} }, manager)).rejects.toThrow(/owner or the accountant/);
    const uid = (await q(s, `select user_id from shop_members where role = 'manager'`))[0].user_id;
    await write(s, { op: 'accountant', user_id: uid });
    await write(s, { op: 'opening', amounts: { cash: 100 } }, manager);
    await s.db.query(`update shop_roles set permissions = array_remove(permissions, 'bookkeeping') where preset = 'manager'`);
    await s.db.query(`update shop_members set role_id = (select id from shop_roles where preset = 'manager' limit 1) where role = 'manager'`);
    await expect(read(s, { op: 'status' }, manager)).rejects.toThrow(/permission/);
  });

  it('answers an account, with a running balance', async () => {
    await sale('s1', 6);
    await sale('s2', 5);
    await postAll(s);
    const r = await read(s, { op: 'account', account: await accountId(s, 'cash'), from: dayOf(5), to: dayOf(0) });
    expect(r.openingSen).toBe(900);
    expect(r.rows.map((x: any) => x.balanceSen)).toEqual([1800]);
  });
});

describe('the books through the life of a shop', () => {
  it('posts what is waiting before history is deleted, and keeps the entries', async () => {
    await enable(s);
    await sale('old', 30);
    const day = dayOf(20);
    await s.db.query(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0)
      on conflict (shop_id, device_id) do update set reported_at = now()`);
    await push(s.db, s.owner, 'bo_delete_history', purgeProof({ request_id: 'p1', before_date: day, confirm: `DELETE HISTORY BEFORE ${day}`, staff_id: 'own1' }));
    expect(await q(s, `select 1 from sales where id = 'old'`)).toEqual([]);
    expect((await entries('sale')).map((e) => e.source_id)).toEqual(['old']);
    expect((await read(s, { op: 'status' })).clearedBefore).toBe(day);
    // The carried-forward stock rows are not booked as new stock.
    await postAll(s);
    expect(await q(s, `select 1 from journal_entries where source_id like 'purge:%'`)).toEqual([]);
  });

  it('stops a clean-up that would delete sales the switched-off books have not recorded', async () => {
    await enable(s);
    await write(s, { op: 'disable' });
    await sale('old', 30);
    const day = dayOf(20);
    await s.db.query(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0)
      on conflict (shop_id, device_id) do update set reported_at = now()`);
    const purge = () => push(s.db, s.owner, 'bo_delete_history',
      purgeProof({ request_id: 'p1', before_date: day, confirm: `DELETE HISTORY BEFORE ${day}`, staff_id: 'own1' }));
    await expect(purge()).rejects.toThrow(/switch it on/);
    await write(s, { op: 'enable' });
    await purge();
    expect(await q(s, `select 1 from sales where id = 'old'`)).toEqual([]);
    expect((await entries('sale')).map((e) => e.source_id)).toEqual(['old']);
  });

  it('the nightly job posts every shop that has the books on', async () => {
    await enable(s);
    await sale('s1');
    await s.db.exec('call app.books_post_job(30, 1)');
    expect((await entries('sale')).length).toBe(1);
  });
});
