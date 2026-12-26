// Bank, cash and expenses (slice B5): what each document books, the drawer's cash, the statement upload and the bank check,
// permissions, repeats, locked months and the event profit.
import { beforeEach, describe, expect, it } from 'vitest';
import { cashAction, saleAction, shiftAction } from './fixtures';
import {
  ago, as, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write,
  type BooksShop, type Json,
} from './books-kit';
import { addShop, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await enable(s);
});

const money = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money_write', p);
const look = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money', p);
const expense = (over: Json = {}) =>
  money({ op: 'expense_add', request_id: randomUUID(), date: dayOf(2), amount_sen: 1000, category: 'supplies', paid_from: 'own', ...over });
const move = (over: Json) => money({ op: 'move_add', request_id: randomUUID(), date: dayOf(2), ...over });
const cashOut = (id: string, sen: number, kind = 'cash_out', days = 2) =>
  push(s.db, s.t1, 'sync_push_cash', cashAction(id, { sen, kind, created_at: ago(days) }));
const sale = (id: string, days = 5, over: Json = {}) => push(s.db, s.t1, 'sync_push_sale', saleAction(id, { created_at: ago(days), ...over }));
const addBank = async (name = 'Maybank') =>
  (await money({ op: 'bank_add', request_id: randomUUID(), name, number: '5621 4433 9012' })).id as string;
const account = async (code: string) =>
  Number((await q<{ n: string }>(s, `select coalesce(sum(l.debit_sen - l.credit_sen), 0) as n from journal_lines l
    join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id where a.shop_id = $1 and a.code = $2`, [DEFAULT_SHOP, code]))[0]!.n);
const count = async (table: string) => Number((await q<{ n: string }>(s, `select count(*) as n from ${table}`))[0]!.n);
const row = (date: string, description: string, amount_sen: number, balance_sen?: number): Json => ({ date, description, amount_sen, balance_sen });
const upload = (bank: string, rows: Json[]) => money({ op: 'statement_import', bank_account_id: bank, rows });
const check = (bank: string, date = dayOf(0)) => look({ op: 'bank_check', bank_account_id: bank, date });

describe('expenses', () => {
  it('books each kind against how it was paid, once per request', async () => {
    const id = randomUUID();
    const p = { op: 'expense_add', request_id: id, date: dayOf(2), amount_sen: 90000, category: 'rent', paid_from: 'own', payee: 'Landlord' };
    const a = await money(p);
    expect(await money(p)).toEqual(a);
    expect(await count('expenses')).toBe(1);
    expect(await account('6000')).toBe(90000);
    expect(await balance(s, 'capital')).toBe(-90000);
    await expense({ paid_from: 'petty', category: 'utilities', amount_sen: 500 });
    await expense({ paid_from: 'bank', category: 'stock', amount_sen: 700 });
    await cashOut('m0', 300);
    await postAll(s);
    await expense({ paid_from: 'drawer', category: 'other', amount_sen: 300, link: { kind: 'cash', id: 'm0' } });
    expect(await balance(s, 'petty_cash')).toBe(-500);
    expect(await balance(s, 'bank')).toBe(-700);
    expect(await balance(s, 'stock_bought')).toBe(700);
    // The float in the open till (RM100), less the cash-out.
    expect(await balance(s, 'cash')).toBe(9700);
    expect(await unbalanced(s)).toEqual([]);
    const list = await look({ op: 'expenses', from: dayOf(30), to: dayOf(0) });
    expect(list.rows).toHaveLength(4);
  });

  it('refuses bad amounts, dates, kinds and payloads', async () => {
    await expect(expense({ amount_sen: 0 })).rejects.toThrow(/more than zero/);
    await expect(expense({ amount_sen: -5 })).rejects.toThrow(/bad amount/);
    await expect(expense({ amount_sen: 1.5 })).rejects.toThrow(/bad amount/);
    await expect(expense({ date: dayOf(-3) })).rejects.toThrow(/future/);
    await expect(expense({ date: '2026-02-30' })).rejects.toThrow(/bad date/);
    await expect(expense({ category: 'x' })).rejects.toThrow(/what it was for/);
    await expect(expense({ paid_from: 'moon' })).rejects.toThrow(/how it was paid/);
    await expect(expense({ event_id: 'nope' })).rejects.toThrow(/unknown event/);
    await expect(expense({ bank_account_id: randomUUID(), paid_from: 'bank' })).rejects.toThrow(/no such bank/);
  });

  it('cancels by reversing, and never edits or deletes', async () => {
    const { id } = await expense({ amount_sen: 800 });
    await expect(money({ op: 'expense_cancel', id, reason: ' ' })).rejects.toThrow(/say why/);
    await money({ op: 'expense_cancel', id, reason: 'entered twice' });
    await money({ op: 'expense_cancel', id, reason: 'entered twice' });
    expect(await account('6070')).toBe(0);
    expect(await count('journal_entries')).toBe(2);
    await expect(s.db.query(`update expenses set amount_sen = 1`)).rejects.toThrow(/never edited/);
    await expect(s.db.query(`update expenses set cancel_reason = 'other'`)).rejects.toThrow(/never edited/);
    await expect(s.db.query(`delete from expenses`)).rejects.toThrow(/never edited/);
    await expect(as(s.db, s.owner, (tx) => tx.query(`select * from expenses`))).rejects.toThrow(/permission denied/);
  });

  it('dates into the next open month when that month is locked', async () => {
    const day = dayOf(40);
    await write(s, { op: 'lock', month: `${day.slice(0, 7)}-01`, reason: 'checked' });
    await expense({ date: day });
    const [e] = await q(s, `select late, to_char(source_date, 'YYYY-MM-DD') as d, entry_date > source_date as later from journal_entries where source_type = 'expense'`);
    expect(e).toEqual({ late: true, d: day, later: true });
  });

  it('is recorded while bookkeeping is off and written into the books when it is on; a cancelled one is not', async () => {
    await write(s, { op: 'disable' });
    await expense();
    const gone = await expense();
    await money({ op: 'expense_cancel', id: gone.id, reason: 'mistake' });
    const spent = async () => (await q(s, `select 1 from journal_entries where source_type = 'expense'`)).length;
    expect(await spent()).toBe(0);
    await write(s, { op: 'enable' });
    await postAll(s);
    expect(await spent()).toBe(1);
  });

  it('suggests monthly expenses and never posts them by itself', async () => {
    const p = { op: 'recurring_save', request_id: 'r1', category: 'rent', amount_sen: 90000, day: 1, paid_from: 'bank', payee: 'Landlord' };
    const { id } = await money(p);
    expect((await money(p)).id).toBe(id);
    await postAll(s);
    expect(await count('expenses')).toBe(0);
    const month = `${dayOf(0).slice(0, 7)}-01`;
    let r = await look({ op: 'recurring' });
    expect(r.rows).toHaveLength(1);
    expect(r.due).toMatchObject([{ id, month, amountSen: 90000 }]);
    const made = await expense({ expense_recurring_id: id, recurring_month: month, category: 'rent', date: month });
    await expect(expense({ expense_recurring_id: id, recurring_month: month })).rejects.toThrow(/already recorded/);
    expect((await look({ op: 'recurring' })).due).toEqual([]);
    await money({ op: 'expense_cancel', id: made.id, reason: 'wrong' });
    expect((await look({ op: 'recurring' })).due).toHaveLength(1);
    await money({ op: 'recurring_skip', id, month });
    expect((await look({ op: 'recurring' })).due).toEqual([]);
    await money({ op: 'recurring_stop', id });
    r = await look({ op: 'recurring' });
    expect(r.rows).toEqual([]);
  });
});

describe('the cash put into and taken out of the drawer', () => {
  const items = async () => (await look({ op: 'drawer' })).items.map((i: any) => [i.kind, i.id, i.sen, i.openSen]);

  it('counts an expense paid from the drawer once, however it is written down', async () => {
    await cashOut('m1', 500);
    await postAll(s);
    const open = await balance(s, 'drawer_open');
    const cash = await balance(s, 'cash');
    // Saved without naming anything, then named.
    const e = await expense({ paid_from: 'drawer', amount_sen: 500 });
    await postAll(s);
    expect([await balance(s, 'cash'), await balance(s, 'drawer_open'), await account('6070')]).toEqual([cash, open - 500, 500]);
    await money({ op: 'link', record_kind: 'expense', record_id: e.id, link: { kind: 'cash', id: 'm1' } });
    expect(await items()).not.toContainEqual(['cash', 'm1', -500, 500]);
    // A second record finds nothing left of it, and is saved on its own.
    await expense({ paid_from: 'drawer', amount_sen: 500, link: { kind: 'cash', id: 'm1' } });
    expect(await count('books_links')).toBe(1);
  });

  it('names a short count, and a corrected count moves only the cash', async () => {
    const close = (counted: number, version: number) => push(s.db, s.t1, 'sync_push_shift', shiftAction({ id: 'sh1', device_id: 'T1',
      opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 10000, closed_at: ago(1), closed_by: 'stf1', counted_cash_sen: counted,
      expected_cash_sen: 25000, edited_by: version > 1 ? 'own1' : null }, version));
    await close(24400, 1);
    await postAll(s);
    const cash = await balance(s, 'cash');
    const e = await expense({ paid_from: 'drawer', amount_sen: 400, link: { kind: 'count', id: 'sh1' } });
    await postAll(s);
    expect(await balance(s, 'cash')).toBe(cash);
    expect(await items()).toContainEqual(['count', 'sh1', -600, 200]);
    await close(24900, 2);
    await postAll(s);
    expect([await balance(s, 'cash'), await balance(s, 'suspense')]).toEqual([cash + 500, 0]);
    await money({ op: 'expense_cancel', id: e.id, reason: 'wrong' });
    await postAll(s);
    expect(await items()).toContainEqual(['count', 'sh1', -100, 100]);
    expect(await unbalanced(s)).toEqual([]);
  });

  it('sorts into the bank, the owner, petty cash, or where money put in came from', async () => {
    await cashOut('a', 100);
    await cashOut('b', 200);
    await cashOut('c', 300);
    await cashOut('d', 400);
    await cashOut('e', 500, 'cash_in');
    await postAll(s);
    const open = await balance(s, 'drawer_open');
    const sort = (id: string, sen: number, to: string) => move({ from: 'cash', to, amount_sen: sen, link: { kind: 'cash', id } });
    await sort('a', 100, 'bank');
    await sort('b', 200, 'owner');
    await sort('c', 300, 'petty');
    await expect(sort('d', 400, 'payables')).rejects.toThrow(/Pay suppliers/);
    await sort('d', 400, 'owner');
    await expect(sort('e', 500, 'bank')).rejects.toThrow(/put into/);
    await move({ from: 'owner', to: 'cash', amount_sen: 500, link: { kind: 'cash', id: 'e' } });
    await postAll(s);
    // The till records and what was written about them cancel out.
    expect(await balance(s, 'drawer_open')).toBe(open - 500);
    expect(await balance(s, 'bank')).toBe(100);
    expect(await account('3100')).toBe(600);
    expect(await balance(s, 'petty_cash')).toBe(300);
    expect(await balance(s, 'capital')).toBe(-500);
    expect((await look({ op: 'drawer' })).sorted).toHaveLength(5);
  });

  it('banks after closing no more than the till counted', async () => {
    await push(s.db, s.t1, 'sync_push_shift', shiftAction({ id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1',
      opening_float_sen: 10000, closed_at: ago(1), closed_by: 'stf1', counted_cash_sen: 25000, expected_cash_sen: 25000, edited_by: null }, 1));
    expect((await look({ op: 'shifts' })).rows).toMatchObject([{ id: 'sh1', suggestSen: 15000 }]);
    await move({ from: 'cash', to: 'bank', amount_sen: 15000, after_shift_id: 'sh1', date: dayOf(1) });
    await expect(move({ from: 'cash', to: 'bank', amount_sen: 15000, after_shift_id: 'sh1', date: dayOf(1) })).rejects.toThrow(/only RM 100\.00/);
    expect((await look({ op: 'shifts' })).rows.filter((r: any) => r.suggestSen > 0)).toEqual([]);
    await postAll(s);
    expect(await balance(s, 'bank')).toBe(15000);
  });
});

describe('card money, petty cash and several banks', () => {
  it('takes the fee off when card money reaches the bank, and shows the cash book', async () => {
    const second = (await addBank(), await addBank('CIMB'));
    await move({ from: 'card_clearing', to: 'bank', to_bank_account_id: second, amount_sen: 10000, fee_sen: 150 });
    expect(await balance(s, 'card_clearing')).toBe(-10000);
    expect(await balance(s, 'bank_b')).toBe(9850);
    expect(await account('6090')).toBe(150);
    await expect(move({ from: 'cash', to: 'bank', amount_sen: 100, fee_sen: 1 })).rejects.toThrow(/fee/);
    await expect(move({ from: 'card_clearing', to: 'cash', amount_sen: 100 })).rejects.toThrow(/goes to the bank/);
    await expect(move({ from: 'bank', to: 'bank', amount_sen: 100 })).rejects.toThrow(/somewhere else/);
    await move({ from: 'owner', to: 'petty', amount_sen: 5000, date: dayOf(5) });
    await expense({ paid_from: 'petty', amount_sen: 1200, date: dayOf(3) });
    const book = await look({ op: 'cashbook', pot: 'petty', from: dayOf(4), to: dayOf(0) });
    expect(book.openingSen).toBe(5000);
    expect(book.rows).toMatchObject([{ outSen: 1200, inSen: 0, balanceSen: 3800 }]);
    const o = await look({ op: 'overview' });
    expect(o.pots).toMatchObject({ pettySen: 3800, card_clearingSen: -10000 });
    expect(o.banks).toMatchObject([{ name: 'Maybank', main: true, last4: '9012' }, { name: 'CIMB', main: false, balanceSen: 9850 }]);
    expect((await q(s, `select last4 from bank_accounts`)).every((r: any) => r.last4 === '9012')).toBe(true);
    // The overview of the books takes all of them in.
    expect((await read(s, { op: 'status' })).money).toMatchObject({ bankSen: 9850, cashSen: 3800 });
  });

  it('takes a starting balance once', async () => {
    await addBank();
    const second = await addBank('CIMB');
    await move({ from: 'opening', to: 'bank', to_bank_account_id: second, amount_sen: 7000 });
    await expect(move({ from: 'opening', to: 'bank', to_bank_account_id: second, amount_sen: 7000 })).rejects.toThrow(/already entered/);
    await expect(move({ from: 'opening', to: 'bank', amount_sen: 7000 })).rejects.toThrow(/opening balances/);
    expect(await balance(s, 'bank_b')).toBe(7000);
  });
});

describe('the bank statement and the monthly check', () => {
  let bank: string;
  beforeEach(async () => {
    bank = await addBank();
  });

  it('adds nothing when the same file is uploaded again, and keeps two identical lines', async () => {
    const rows = [row(dayOf(3), 'ATM', -5000), row(dayOf(3), 'ATM', -5000), row(dayOf(2), 'Transfer in', 10000, 90000)];
    expect(await upload(bank, rows)).toEqual({ added: 3, already: 0, beforeStart: 0 });
    expect(await upload(bank, rows)).toEqual({ added: 0, already: 3, beforeStart: 0 });
    expect(await upload(bank, [...rows, row(dayOf(1), 'New', 100)])).toEqual({ added: 1, already: 3, beforeStart: 0 });
    expect(await count('bank_lines')).toBe(4);
    expect(await upload(bank, [row(dayOf(200), 'old', 1)])).toMatchObject({ added: 0, beforeStart: 1 });
  });

  it('treats the file as hostile', async () => {
    await expect(upload(bank, [])).rejects.toThrow(/1 to 5000/);
    await expect(upload(bank, Array.from({ length: 5001 }, () => row(dayOf(1), 'x', 1)))).rejects.toThrow(/1 to 5000/);
    for (const bad of [row('01/02/2026', 'x', 1), row('2026-02-30', 'x', 1), row(dayOf(-9), 'x', 1), row(dayOf(1), 'x', 0),
      row(dayOf(1), 'x', 1.5), row(dayOf(1), 'x', 2e12), row(dayOf(1), 'y'.repeat(201), 1),
      { date: dayOf(1), description: 'x', amount_sen: '100' }, { date: dayOf(1), amount_sen: 1, balance_sen: 'x' }]) {
      await expect(upload(bank, [row(dayOf(1), 'good', 1), bad as Json])).rejects.toThrow(/rejected/);
    }
    expect(await count('bank_lines')).toBe(0);
  });

  it('suggests, confirms, and shows whether the bank and the books agree', async () => {
    await move({ from: 'owner', to: 'bank', amount_sen: 20000, date: dayOf(6) });
    await expense({ paid_from: 'bank', amount_sen: 3000, date: dayOf(4) });
    await expense({ paid_from: 'bank', amount_sen: 400, date: dayOf(1) }); // a cheque not yet at the bank
    await upload(bank, [row(dayOf(5), 'OWNER', 20000), row(dayOf(4), 'SHOP', -3000), row(dayOf(2), 'SERVICE CHARGE', -100)]);
    let c = await check(bank);
    expect(c.suggestions).toHaveLength(2);
    expect(c.bankOnlyCount).toBe(3);
    const pairs = c.suggestions.map((x: any) => ({ bank_line_id: x.bankLineId, journal_line_ids: [x.journalLineId] }));
    expect(await money({ op: 'match', pairs })).toEqual({ matched: 2 });
    expect(await money({ op: 'match', pairs })).toEqual({ matched: 0 });
    await money({ op: 'statement_balance', request_id: 'b1', bank_account_id: bank, date: dayOf(0), balance_sen: 16900 });
    c = await check(bank);
    expect(c).toMatchObject({ statementSen: 16900, adjustedSen: 17000, booksSen: 16600, bookOnlySen: -400, bankOnlySen: -100 });
    let lines = (await read(s, { op: 'check', from: dayOf(30), to: dayOf(0) })).rows;
    expect(lines.find((r: any) => r.key === 'bank_bank')).toMatchObject({ posSen: 16900, booksSen: 17000, diffSen: 100 });

    // The unmatched charge becomes an expense in one step.
    const fee = c.bankLines[0];
    const p = { op: 'expense_add', request_id: 'fee', bank_line_id: fee.id, category: 'bank_fees', amount_sen: 100, paid_from: 'bank', date: dayOf(0) };
    const a = await money(p);
    expect(await money(p)).toEqual(a);
    c = await check(bank);
    expect(c.adjustedSen - c.statementSen).toBe(0);
    expect(c.bankOnlyCount).toBe(0);
    lines = (await read(s, { op: 'check', from: dayOf(30), to: dayOf(0) })).rows;
    expect(lines.find((r: any) => r.key === 'bank_bank')).toMatchObject({ diffSen: 0 });
    // The other lines of the check are still there.
    expect(lines.map((r: any) => r.key)).toEqual(expect.arrayContaining(['sales', 'sst', 'stock', 'deposits']));

    // Cancelling a matched document frees the statement line.
    await money({ op: 'expense_cancel', id: a.id, reason: 'wrong' });
    expect((await check(bank)).bankOnlyCount).toBe(1);
  });

  it('records a deposit or a transfer from the statement, and refuses wrong matches', async () => {
    const other = await addBank('CIMB');
    await upload(bank, [row(dayOf(3), 'CARD SETTLEMENT', 9850), row(dayOf(2), 'TO CIMB', -500)]);
    await upload(other, [row(dayOf(2), 'FROM MAYBANK', 500)]);
    const c = await check(bank);
    const [dep, out] = c.bankLines;
    await expect(move({ from: 'card_clearing', to: 'bank', amount_sen: 9000, bank_line_id: dep.id })).rejects.toThrow(/same as on the statement/);
    await move({ from: 'card_clearing', to: 'bank', amount_sen: 10000, fee_sen: 150, bank_line_id: dep.id });
    await move({ from: 'bank', to: 'bank', to_bank_account_id: other, amount_sen: 500, bank_line_id: out.id });
    expect((await check(bank)).bankOnlyCount).toBe(0);
    const theirs = await check(other);
    expect(theirs.suggestions).toHaveLength(1);
    // A book line of the other account, or amounts that do not add up, cannot be matched.
    await expect(money({ op: 'match', pairs: [{ bank_line_id: theirs.bankLines[0].id, journal_line_ids: [randomUUID()] }] })).rejects.toThrow(/not matched yet/);
    await money({ op: 'match', pairs: [{ bank_line_id: theirs.bankLines[0].id, journal_line_ids: [theirs.bookLines[0].id] }] });
    await money({ op: 'unmatch', bank_line_id: theirs.bankLines[0].id });
    expect((await check(other)).bankOnlyCount).toBe(1);
  });

  it('takes a wrong upload out again, unless lines of it are matched', async () => {
    await move({ from: 'owner', to: 'bank', amount_sen: 100, date: dayOf(2) });
    await upload(bank, [row(dayOf(2), 'x', 100)]);
    const c = await check(bank);
    const batch = c.uploads[0].batchId;
    await money({ op: 'match', pairs: [{ bank_line_id: c.bankLines[0].id, journal_line_ids: [c.bookLines[0].id] }] });
    await expect(money({ op: 'statement_remove', batch_id: batch })).rejects.toThrow(/undo the matches/);
    await money({ op: 'unmatch', bank_line_id: c.bankLines[0].id });
    expect(await money({ op: 'statement_remove', batch_id: batch })).toEqual({ removed: 1 });
    expect(await upload(bank, [row(dayOf(2), 'x', 100)])).toMatchObject({ added: 1 });
  });

  it('counts a sale paid by bank transfer', async () => {
    await s.db.query(`insert into payment_types (id, name, kind) values ('transfer', 'Bank transfer', 'bank_transfer')`);
    await sale('s1', 2, { payment_method: 'transfer', tendered_sen: null, change_sen: null, payment_ref: 'x' });
    await postAll(s);
    const c = await check(bank);
    expect(c.bookLines).toHaveLength(1);
  });
});

describe('who may', () => {
  it('needs the bookkeeping permission, a plan and a shop that can write', async () => {
    const manager = await addUser(s.db, 'manager');
    await money({ op: 'bank_add', request_id: 'b', name: 'Bank' }, manager);
    await s.db.query(`update shop_roles set permissions = array_remove(permissions, 'bookkeeping') where preset = 'manager'`);
    await s.db.query(`update shop_members set role_id = (select id from shop_roles where preset = 'manager' limit 1) where role = 'manager'`);
    await expect(look({ op: 'overview' }, manager)).rejects.toThrow(/permission/);
    await expect(money({ op: 'bank_add', request_id: 'c', name: 'Bank' }, manager)).rejects.toThrow(/permission/);
    await expect(look({ op: 'overview' }, s.t1)).rejects.toThrow(/rejected/);

    await s.db.query(`delete from app.books_entitlements`);
    await expect(expense()).rejects.toThrow(/plan/);
    expect((await look({ op: 'overview' })).available).toBe(false);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [DEFAULT_SHOP]);
    await s.db.query(`update shops set trial_ends_at = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    await expect(expense()).rejects.toThrow();
    expect((await look({ op: 'overview' })).available).toBe(true);
  });

  it('never reaches another shop', async () => {
    const bank = await addBank();
    const { id } = await expense({ paid_from: 'bank', bank_account_id: bank });
    await upload(bank, [row(dayOf(1), 'x', 100)]);
    await cashOut('m1', 500);
    const line = (await check(bank)).bankLines[0].id;
    const other = await addShop(s.db);
    const them = await addUser(s.db, 'owner', undefined, other);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [other]);
    await write(s, { op: 'enable' }, them);
    expect((await look({ op: 'overview' }, them)).banks).toEqual([]);
    expect((await look({ op: 'expenses', from: dayOf(30), to: dayOf(0) }, them)).rows).toEqual([]);
    expect((await look({ op: 'drawer' }, them)).items).toEqual([]);
    await expect(money({ op: 'expense_cancel', id, reason: 'x' }, them)).rejects.toThrow(/no such/);
    await expect(money({ op: 'statement_import', bank_account_id: bank, rows: [row(dayOf(1), 'x', 1)] }, them)).rejects.toThrow(/no such bank/);
    await expect(money({ op: 'match', pairs: [{ bank_line_id: line, journal_line_ids: [randomUUID()] }] }, them)).rejects.toThrow(/no such/);
    await expect(money({ op: 'move_add', request_id: 'z', date: dayOf(2), from: 'cash', to: 'owner', amount_sen: 500, link: { kind: 'cash', id: 'm1' } }, them))
      .rejects.toThrow(/not there/);
  });
});

describe('event profit', () => {
  it('is sales less stall rent, stock and helpers', async () => {
    await s.db.query(`insert into events (id, name, starts_on, ends_on, status, device_id, started_at) values ('ev', 'Fair', $1, $1, 'ended', 'T1', now())`, [dayOf(5)]);
    await sale('s1', 5);
    await expense({ event_id: 'ev', category: 'stall_rent', amount_sen: 200 });
    await expense({ event_id: 'ev', category: 'helpers', amount_sen: 100 });
    let p = await look({ op: 'event_profit', event_id: 'ev' });
    expect(p).toMatchObject({ salesSen: 900, stallSen: 200, helpersSen: 100, otherSen: 0, soldCostSen: 400, stockSen: 400, profitSen: 200 });
    await expense({ event_id: 'ev', category: 'stock', amount_sen: 350 });
    p = await look({ op: 'event_profit', event_id: 'ev' });
    expect(p).toMatchObject({ stockSen: 350, stockBoughtSen: 350, profitSen: 250 });
    expect(p.expenses).toHaveLength(3);
  });
});
