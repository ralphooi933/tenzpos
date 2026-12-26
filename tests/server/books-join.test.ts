// The bookkeeping parts working together: one way to pay a supplier, which bank account, receipt photos, event costs on hosted.
import { beforeEach, describe, expect, it } from 'vitest';
import { cashAction } from './fixtures';
import {
  ago, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced,
  type BooksShop, type Json,
} from './books-kit';
import { ap, bill, pay, supplier } from './books-ap-kit';
import { addShop, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await enable(s);
});

const money = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money_write', p);
const look = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money', p);
const cashOut = (id: string, sen: number, days = 2) =>
  push(s.db, s.t1, 'sync_push_cash', cashAction(id, { sen, kind: 'cash_out', created_at: ago(days) }));
const sortMove = (cash: string, sen: number, to: string, over: Json = {}) =>
  money({ op: 'move_add', request_id: randomUUID(), date: dayOf(2), amount_sen: sen, from: 'cash', to, link: { kind: 'cash', id: cash }, ...over });
const sortExpense = (cash: string, sen: number) =>
  money({ op: 'expense_add', request_id: randomUUID(), date: dayOf(2), amount_sen: sen, category: 'supplies', paid_from: 'drawer', link: { kind: 'cash', id: cash } });
const fromDrawer = (sup: string, billId: string, sen: number, cash: string) =>
  pay(s, sup, [[billId, sen]], { method: 'cash_drawer', link: { kind: 'cash', id: cash } });
const owed = async () => (await ap(s, { op: 'due' })).aging.totalSen as number;
/** The cash-outs nothing explains yet, with what is left of each. */
const drawer = async (): Promise<Array<{ id: string; sen: number }>> => (await look({ op: 'drawer' })).items.filter((i: any) => i.kind === 'cash').map((i: any) => ({ id: i.id as string, sen: i.openSen as number }));
const links = async () => (await q(s, 'select 1 from books_links')).length;
/** Payables in the ledger are the unpaid bills, and only the till moved the cash: its float less its cash-outs. */
const invariants = async () => {
  await postAll(s);
  expect(-(await balance(s, 'payables')) || 0).toBe(await owed());
  const [till] = await q<{ n: number }>(s, `select (10000 - coalesce(sum(sen), 0))::int as n from cash_movements where kind = 'cash_out'`);
  expect(await balance(s, 'cash')).toBe(till!.n);
  expect(await unbalanced(s)).toEqual([]);
};

describe('one way to pay a supplier', () => {
  it('cannot count the same cash twice: paid on the bills screen, then written down again', async () => {
    const sup = await supplier(s);
    const b = await bill(s, sup, 10000);
    await cashOut('c1', 6000);
    await fromDrawer(sup, b, 6000, 'c1');
    await expect(sortMove('c1', 6000, 'payables')).rejects.toThrow(/Pay suppliers/);
    // Saved, but nothing is left of the cash-out for them to name, and the cash does not move again.
    await sortMove('c1', 6000, 'owner');
    await sortExpense('c1', 6000);
    expect(await links()).toBe(1);
    expect(await drawer()).toEqual([]);
    await invariants();
  });

  it('refuses to book a supplier debt off without a bill', async () => {
    await bill(s, await supplier(s), 10000);
    await cashOut('c1', 6000);
    await expect(sortMove('c1', 6000, 'payables')).rejects.toThrow(/Pay suppliers/);
    await expect(money({ op: 'move_add', request_id: randomUUID(), date: dayOf(1), amount_sen: 100, from: 'petty', to: 'payables' }))
      .rejects.toThrow(/Pay suppliers/);
    await invariants();
  });

  it('frees the cash-out for another record when the one naming it is cancelled', async () => {
    await cashOut('c1', 6000);
    const { id } = await sortExpense('c1', 6000);
    expect(await drawer()).toEqual([]);
    await money({ op: 'expense_cancel', id, reason: 'it paid the bill' });
    expect(await drawer()).toEqual([{ id: 'c1', sen: 6000 }]);
    const sup = await supplier(s);
    await fromDrawer(sup, await bill(s, sup, 10000), 6000, 'c1');
    expect(await drawer()).toEqual([]);
    await invariants();
  });

  it('leaves what a payment did not use to be sorted, and gives it back when the payment is undone', async () => {
    const sup = await supplier(s);
    const b = await bill(s, sup, 4000);
    await cashOut('c1', 10000);
    const paid = await fromDrawer(sup, b, 4000, 'c1');
    expect((await drawer()).map((m) => m.sen)).toEqual([6000]);
    await sortExpense('c1', 6000);
    expect(await drawer()).toEqual([]);
    await invariants();
    await push(s.db, s.owner, 'bo_ap_write', { op: 'undo_payment', id: paid.id, reason: 'wrong bill' });
    expect((await drawer()).map((m) => m.sen)).toEqual([4000]);
    await invariants();
    await sortMove('c1', 4000, 'owner');
    expect(await drawer()).toEqual([]);
    await invariants();
  });
});



const addBank = async (name: string) =>
  (await money({ op: 'bank_add', request_id: randomUUID(), name, number: '5621 4433 9012' })).id as string;
const upload = (bank: string, rows: Json[]) => money({ op: 'statement_import', bank_account_id: bank, rows });
const line = (amount_sen: number, description: string, days = 1) => ({ date: dayOf(days), description, amount_sen });
const check = (bank: string) => look({ op: 'bank_check', bank_account_id: bank, date: dayOf(0) });
const ar = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_ar_write', p);
const customer = async () => (await ar({ op: 'customer_save', request_id: randomUUID(), name: 'Kedai Ali', terms_days: 30 })).id as string;
const receive = (cust: string, sen: number, over: Json = {}) =>
  ar({ op: 'receipt', request_id: randomUUID(), customer_id: cust, date: dayOf(1), method: 'bank_transfer', amount_sen: sen, ...over });
const paidFromStatement = (sup: string, billId: string, sen: number, lineId: string, over: Json = {}) =>
  pay(s, sup, [[billId, sen]], { bank_line_id: lineId, date: dayOf(5), ...over });
const match = (bankLineId: string, journalLineId: string) =>
  money({ op: 'match', pairs: [{ bank_line_id: bankLineId, journal_line_ids: [journalLineId] }] });
const suggestAndMatch = async (bank: string) => {
  const c = await check(bank);
  expect(c.suggestions).toHaveLength(c.bankLines.length);
  for (const m of c.suggestions) await match(m.bankLineId, m.journalLineId);
};

describe('which bank account', () => {
  it('pays and is paid through the chosen account, and each is matched in its own check', async () => {
    const main = await addBank('Maybank');
    const second = await addBank('CIMB');
    const sup = await supplier(s);
    const b = await bill(s, sup, 10000);
    await pay(s, sup, [[b, 3000]]);
    await pay(s, sup, [[b, 2000]], { bank_account_id: second, method: 'cheque' });
    const cust = await customer();
    await receive(cust, 700);
    await receive(cust, 900, { bank_account_id: second });
    await receive(cust, 100, { method: 'cash', kept_apart: true, bank_account_id: second });
    await postAll(s);
    expect(await balance(s, 'bank')).toBe(700 - 3000);
    expect(await balance(s, 'bank_b')).toBe(900 - 2000);
    await upload(main, [line(-3000, 'to supplier'), line(700, 'from Ali')]);
    await upload(second, [line(-2000, 'cheque'), line(900, 'from Ali')]);
    for (const bank of [main, second]) {
      await suggestAndMatch(bank);
      expect(await check(bank)).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0 });
    }
    await invariants();
    await money({ op: 'bank_edit', id: second, name: 'CIMB', active: false });
    await expect(pay(s, sup, [[b, 100]], { bank_account_id: second })).rejects.toThrow(/switched off/);
    await expect(receive(cust, 100, { bank_account_id: second })).rejects.toThrow(/switched off/);
    await expect(pay(s, sup, [[b, 100]], { bank_account_id: randomUUID() })).rejects.toThrow(/no such bank/);
  });

  it('records a supplier payment from a statement line, matched; undoing frees the line for the next', async () => {
    const main = await addBank('Maybank');
    const second = await addBank('CIMB');
    const sup = await supplier(s);
    const b = await bill(s, sup, 10000);
    await upload(second, [line(-4000, 'transfer to supplier')]);
    const l = (await check(second)).bankLines[0].id as string;
    await expect(paidFromStatement(sup, b, 3000, l)).rejects.toThrow(/same as on the statement/);
    await expect(paidFromStatement(sup, b, 4000, l, { method: 'cash_drawer', link: { kind: 'cash', id: 'x' } })).rejects.toThrow(/from the bank/);
    const paid = await paidFromStatement(sup, b, 4000, l, { bank_account_id: main });
    expect(await check(second)).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0, booksSen: -4000 });
    expect((await ap(s, { op: 'payments' })).rows[0]).toMatchObject({ date: dayOf(1), bankName: 'CIMB' });
    await expect(paidFromStatement(sup, b, 4000, l)).rejects.toThrow(/already matched/);
    await invariants();
    await push(s.db, s.owner, 'bo_ap_write', { op: 'undo_payment', id: paid.id, reason: 'wrong supplier' });
    expect(await check(second)).toMatchObject({ bankOnlyCount: 1, bookOnlySen: 0, booksSen: 0 });
    // Paid first, matched afterwards.
    await pay(s, sup, [[b, 4000]], { bank_account_id: second });
    await suggestAndMatch(second);
    expect(await check(second)).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0 });
    await invariants();
  });

  it('matches a customer payment, and a cancelled one leaves the check right whether matched or not', async () => {
    const main = await addBank('Maybank');
    const cust = await customer();
    const first = await receive(cust, 5000);
    await upload(main, [line(5000, 'from Ali')]);
    await suggestAndMatch(main);
    // A bounced cheque: the money is on the statement both ways.
    await ar({ op: 'receipt_cancel', receipt_id: first.id, reason: 'bounced' });
    await upload(main, [line(-5000, 'returned cheque', 0)]);
    await suggestAndMatch(main);
    expect(await check(main)).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0, booksSen: 0 });
    // A mistake: cancelled and entered again, the live one is the one suggested.
    const wrong = await receive(cust, 800);
    await ar({ op: 'receipt_cancel', receipt_id: wrong.id, reason: 'wrong customer' });
    await receive(cust, 800);
    await upload(main, [line(800, 'from Abu')]);
    const c = await check(main);
    expect(c).toMatchObject({ booksSen: 800, bookOnlySen: 800 });
    await suggestAndMatch(main);
    const after = await check(main);
    expect(after).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0 });
    expect(after.bookLines.map((x: any) => x.sen).sort()).toEqual([-800, 800]);
  });
});

describe('photos of expense receipts', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 7)]).toString('base64');
  const moneyw = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money_write', p);
  const moneyr = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money', p);
  const spend = async () => (await moneyw({ op: 'expense_add', request_id: randomUUID(), date: dayOf(1), amount_sen: 500, category: 'rent', paid_from: 'own' })).id as string;
  const attach = (id: string, over: Json = {}, user = s.owner) =>
    moneyw({ op: 'expense_photo', id, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg, quality: 'good', ...over }, user);

  it('keeps one photo per expense, takes a repeat once, and never changes it', async () => {
    const id = await spend();
    const request = randomUUID();
    expect((await attach(id, { request_id: request })).status).toBe('ok');
    expect((await attach(id, { request_id: request })).status).toBe('ok');
    await expect(attach(id)).rejects.toThrow(/already has its photo/);
    expect(await moneyr({ op: 'photo', id })).toEqual({ mime: 'image/jpeg', data: jpeg });
    await moneyw({ op: 'expense_cancel', id, reason: 'twice' });
    expect((await moneyr({ op: 'photo', id })).data).toBe(jpeg);
    await expect(s.db.query('delete from ap_photo_data')).rejects.toThrow(/cannot be changed or removed/);
    await expect(s.db.query('delete from ap_photos')).rejects.toThrow(/cannot be changed or removed/);
    await expect(s.db.query(`update ap_photos set quality = 'pdf'`)).rejects.toThrow(/cannot be changed or removed/);
    await expect(push(s.db, s.owner, 'bo_ap_photo', { op: 'remove', id: (await q(s, 'select id from ap_photos'))[0].id })).rejects.toThrow();
  });

  it('checks the file by its bytes, counts it in the yearly number and keeps it to the shop', async () => {
    const id = await spend();
    await expect(attach(id, { mime: 'image/png' })).rejects.toThrow(/photo or a PDF/);
    await expect(attach(id, { data: Buffer.from('<svg onload=alert(1)>').toString('base64') })).rejects.toThrow(/not what it says/);
    await s.db.query('insert into app.ap_photo_limits (shop_id, per_year) values ($1, 1)', [DEFAULT_SHOP]);
    await attach(id);
    const second = await spend();
    expect(await attach(second)).toEqual({ status: 'limit' });
    expect((await moneyr({ op: 'overview' })).photoUsage).toEqual({ used: 1, limit: 1 });
    const other = await addShop(s.db);
    const stranger = await addUser(s.db, 'owner', undefined, other);
    // Another shop's owner asking by id gets nothing.
    expect(await moneyr({ op: 'photo', id }, stranger).catch(() => null)).toBeNull();
    await expect(attach(second, {}, stranger)).rejects.toThrow();
  });
});

describe('event costs on the hosted service without the add-on', () => {
  const moneyw = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money_write', p);
  const moneyr = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money', p);
  const cost = (over: Json = {}) =>
    ({ op: 'expense_add', request_id: randomUUID(), date: dayOf(1), amount_sen: 500, category: 'stall_rent', paid_from: 'drawer', event_id: 'ev1', ...over });

  beforeEach(async () => {
    // A shop that never had the add-on: nothing started.
    await s.db.query('delete from books_settings');
    await s.db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [DEFAULT_SHOP]);
    await s.db.query('delete from app.books_entitlements');
    await s.db.query(`update settings set edition = 'event' where shop_id = $1`, [DEFAULT_SHOP]);
    await s.db.query(`insert into events (id, shop_id, device_id, name, starts_on, ends_on, status, started_at, ended_at) values ('ev1', $1, 'T1', 'Bazaar', $2, $2, 'ended', now(), now())`, [DEFAULT_SHOP, dayOf(1)]);
  });

  it('records and cancels an event cost and shows the profit', async () => {
    expect(await moneyr({ op: 'overview' })).toMatchObject({ available: false, eventCostsOnly: true });
    await push(s.db, s.t1, 'sync_push_cash', cashAction('c1', { kind: 'cash_out', sen: 500, created_at: ago(1) }));
    expect((await moneyr({ op: 'drawer' })).items.map((i: Json) => i.id)).toContain('c1');
    const { id } = await moneyw(cost({ link: { kind: 'cash', id: 'c1' } }));
    expect(await moneyr({ op: 'event_profit', event_id: 'ev1' })).toMatchObject({ stallSen: 500 });
    await moneyw({ op: 'expense_cancel', id, reason: 'typed twice' });
    expect(await moneyr({ op: 'event_profit', event_id: 'ev1' })).toMatchObject({ stallSen: 0 });
  });

  it('can use nothing else of the add-on', async () => {
    // The closings are read: the cost form offers "after closing", as every form that takes drawer money does.
    await expect(moneyr({ op: 'shifts' })).resolves.toBeTruthy();
    const no = /not part of this shop's plan/;
    for (const over of [{ event_id: '' }, { bank_account_id: randomUUID() }, { bank_line_id: randomUUID() },
      { expense_recurring_id: randomUUID(), recurring_month: `${dayOf(1).slice(0, 7)}-01` }]) {
      await expect(moneyw(cost(over))).rejects.toThrow(no);
    }
    for (const op of ['recurring_save', 'recurring_stop', 'recurring_skip', 'move_add', 'move_cancel', 'expense_photo', 'bank_add', 'bank_edit',
      'statement_import', 'statement_remove', 'statement_balance', 'match', 'unmatch']) {
      await expect(moneyw({ op, id: randomUUID(), request_id: randomUUID(), name: 'x' })).rejects.toThrow(no);
    }
    for (const op of ['expenses', 'recurring', 'moves', 'cashbook', 'bank_check', 'photo']) {
      await expect(moneyr({ op, id: randomUUID() })).rejects.toThrow(no);
    }
    for (const op of ['supplier_details', 'supplier_bank', 'save', 'discard', 'approve', 'cancel', 'pay', 'undo_payment']) {
      await expect(push(s.db, s.owner, 'bo_ap_write', { op, id: randomUUID(), supplier_id: randomUUID() })).rejects.toThrow(no);
    }
    await expect(push(s.db, s.owner, 'bo_ar_write', { op: 'customer_save', request_id: randomUUID(), name: 'x', terms_days: 30 })).rejects.toThrow(no);
    await expect(push(s.db, s.owner, 'bo_books_write', { op: 'enable', start_date: dayOf(30) })).rejects.toThrow(no);
    await expect(push(s.db, s.owner, 'bo_ap_photo', { op: 'add', bill_id: randomUUID(), request_id: randomUUID(), mime: 'image/jpeg', data: 'AAAA' })).rejects.toThrow();
  });

  it('is only for an Event shop, and a shop whose add-on ended still reads its records', async () => {
    await s.db.query(`update settings set edition = 'full' where shop_id = $1`, [DEFAULT_SHOP]);
    await expect(moneyw(cost())).rejects.toThrow(/not part of this shop's plan/);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [DEFAULT_SHOP]);
    await enable(s);
    await s.db.query('delete from app.books_entitlements');
    await s.db.query(`update settings set edition = 'event' where shop_id = $1`, [DEFAULT_SHOP]);
    expect((await moneyr({ op: 'recurring' })).rows).toEqual([]);
    await expect(moneyw({ op: 'bank_add', request_id: randomUUID(), name: 'x' })).rejects.toThrow(/not part of this shop's plan/);
  });
});
