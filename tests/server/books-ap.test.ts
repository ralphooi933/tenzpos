// Accounts payable: bills, approval, matching, payments, statements, permissions, and the ledger agreeing with the unpaid bills.
import { beforeEach, describe, expect, it } from 'vitest';
import { cashAction } from './fixtures';
import { ap, apw, bill, draft, limit, manager, pay, settled, supplier } from './books-ap-kit';
import { accountId, ago, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop } from './books-kit';
import { addShop, addUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
let sup: string;
beforeEach(async () => {
  s = await booksShop(server());
  await enable(s);
  sup = await supplier(s);
});

const payablesRow = async () =>
  (await read(s, { op: 'check', from: dayOf(60), to: dayOf(0) })).rows.find((r: { key: string }) => r.key === 'payables');
const agrees = async () => {
  const row = await payablesRow();
  if (row) expect(row.diffSen).toBe(0);
  expect(await unbalanced(s)).toEqual([]);
};

describe('bills and approval', () => {
  it('never puts a bill on stock: the delivery already did, and the goods would count twice', async () => {
    for (const key of ['inventory', 'ingredients']) {
      await expect(draft(s, sup, { lines: [{ account_id: await accountId(s, key), amount_sen: 10000 }] })).rejects.toThrow('choose what the money was for');
    }
    const { accounts } = await ap(s, { op: 'info' });
    expect(accounts.map((a: { systemKey: string | null }) => a.systemKey)).toEqual(expect.arrayContaining(['grni', 'stock_bought', 'stock_adjust']));
    expect(accounts.some((a: { systemKey: string | null }) => a.systemKey === 'inventory')).toBe(false);
  });

  it('counts only once approved: Dr what it was for, Cr payables', async () => {
    const d = await draft(s, sup);
    await postAll(s);
    expect(await balance(s, 'payables')).toBe(0);
    await apw(s, { op: 'approve', id: d.id, confirm_own: true });
    expect(await balance(s, 'payables')).toBe(-10000);
    expect(await balance(s, 'stock_bought')).toBe(10000);
    await agrees();
    // Again is harmless.
    await apw(s, { op: 'approve', id: d.id, confirm_own: true });
    await postAll(s);
    expect(await balance(s, 'payables')).toBe(-10000);
  });

  it('refuses an approval that leaves part of the total unexplained', async () => {
    const d = await draft(s, sup, { total_sen: 12000 });
    await expect(apw(s, { op: 'approve', id: d.id, confirm_own: true })).rejects.toThrow(/whole total/);
  });

  it('never lets a manager approve what they entered; the owner must say they checked it', async () => {
    const m = await manager(s);
    const theirs = await draft(s, sup, {}, m);
    await expect(apw(s, { op: 'approve', id: theirs.id, confirm_own: true }, m)).rejects.toThrow(/another manager or the owner/);
    await apw(s, { op: 'approve', id: theirs.id });
    const mine = await draft(s, sup, { total_sen: 500, lines: [{ account_id: await accountId(s, 'goodwill'), amount_sen: 500 }] });
    await expect(apw(s, { op: 'approve', id: mine.id })).rejects.toThrow(/entered this bill yourself/);
    expect(await apw(s, { op: 'approve', id: mine.id }, m)).toMatchObject({ selfApproved: false });
  });

  it('a manager who changed someone else\'s draft cannot approve it either', async () => {
    const [a, b] = [await manager(s), await manager(s)];
    const d = await draft(s, sup, {}, a);
    await apw(s, { op: 'save', id: d.id, supplier_id: sup, date: dayOf(10), total_sen: 10000,
      lines: [{ account_id: await accountId(s, 'stock_bought'), amount_sen: 10000 }] }, b);
    await expect(apw(s, { op: 'approve', id: d.id }, b)).rejects.toThrow(/another manager or the owner/);
  });

  it('gives purchasing drafts only, and nothing to others', async () => {
    const m = await manager(s);
    await limit(s, m, ['purchasing']);
    const d = await draft(s, sup, {}, m);
    await expect(apw(s, { op: 'approve', id: d.id }, m)).rejects.toThrow(/permission/);
    await expect(pay(s, sup, [[d.id, 1]]).then(() => 1)).rejects.toThrow(/not waiting/);
    await expect(ap(s, { op: 'due' }, m)).rejects.toThrow(/permission/);
    expect((await ap(s, { op: 'list', status: 'all' }, m)).rows).toHaveLength(1);
    await limit(s, m, ['catalog']);
    await expect(ap(s, { op: 'info' }, m)).rejects.toThrow(/permission/);
    await expect(ap(s, { op: 'info' }, s.t1)).rejects.toThrow();
  });

  it('warns about the same number, or the same total on the same day', async () => {
    await bill(s, sup, 10000, { number: 'A-1' });
    const same = await draft(s, sup, { number: 'a-1', total_sen: 900, date: dayOf(3), lines: [{ account_id: await accountId(s, 'stock_bought'), amount_sen: 900 }] });
    expect(same.duplicates).toMatchObject([{ why: 'number' }]);
    await expect(apw(s, { op: 'approve', id: same.id, confirm_own: true })).rejects.toThrow(/already entered/);
    await apw(s, { op: 'approve', id: same.id, confirm_own: true, confirm_duplicate: true });
    expect((await draft(s, await supplier(s, 'Other'))).duplicates).toMatchObject([{ why: 'amount' }]);
  });

  it('a repeated request makes one draft; another payload under the same id is refused', async () => {
    const p = { op: 'save', request_id: 'r1', supplier_id: sup, date: dayOf(2), total_sen: 100 };
    const a = await apw(s, p);
    expect((await apw(s, p)).id).toBe(a.id);
    await expect(apw(s, { ...p, total_sen: 200 })).rejects.toThrow(/reused/);
    await expect(apw(s, { ...p, request_id: 'r2', date: dayOf(-3) })).rejects.toThrow(/future/);
  });

  it('keeps approved bills unchanged, throws drafts away, and cancels by reversal', async () => {
    const d = await draft(s, sup);
    await apw(s, { op: 'discard', id: d.id });
    expect(await q(s, 'select 1 from ap_bills')).toEqual([]);
    const id = await bill(s, sup);
    await expect(apw(s, { op: 'discard', id })).rejects.toThrow(/never deleted/);
    await expect(apw(s, { op: 'save', id, supplier_id: sup, date: dayOf(10), total_sen: 1 })).rejects.toThrow(/cannot be changed/);
    await expect(s.db.query(`update ap_bills set total_sen = 1 where id = $1`, [id])).rejects.toThrow(/cannot be changed/);
    await expect(s.db.query(`delete from ap_bill_lines where ap_bill_id = $1`, [id])).rejects.toThrow(/cannot be changed/);
    await expect(apw(s, { op: 'cancel', id, reason: '' })).rejects.toThrow(/reason/);
    await apw(s, { op: 'cancel', id, reason: 'entered twice' });
    await apw(s, { op: 'cancel', id, reason: 'entered twice' });
    expect(await balance(s, 'payables')).toBe(0);
    await agrees();
    await expect(as(s.db, s.owner, (tx) => tx.query('select bo_supplier_delete($1)', [sup]))).rejects.toThrow(/has bills/);
  });

  it('books a bill dated in a locked month in the next open one', async () => {
    const lastMonthDay = 35;
    const month = `${dayOf(lastMonthDay).slice(0, 7)}-01`;
    await write(s, { op: 'lock', month, reason: 'done' });
    await bill(s, sup, 700, { date: dayOf(lastMonthDay) });
    const e = await q<{ late: boolean }>(s, `select late from journal_entries where source_type = 'ap_bill'`);
    expect(e[0]!.late).toBe(true);
    await agrees();
  });

  it('refuses writes without the add-on and for a lapsed shop', async () => {
    await s.db.query(`delete from app.books_entitlements`);
    await expect(draft(s, sup)).rejects.toThrow(/not part of this shop's plan/);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [DEFAULT_SHOP]);
    await s.db.query(`update shops set trial_ends_at = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    await expect(draft(s, sup)).rejects.toThrow();
    await expect(ap(s, { op: 'due' })).resolves.toMatchObject({ bills: [] });
  });

  it('does not reach another shop', async () => {
    const id = await bill(s, sup);
    const other = await addShop(s.db, 'Other');
    const stranger = await addUser(s.db, 'owner', undefined, other);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [other]);
    await expect(ap(s, { op: 'bill', id }, stranger)).rejects.toThrow(/no such bill/);
    await expect(apw(s, { op: 'supplier_details', supplier_id: sup }, stranger)).rejects.toThrow(/unknown supplier/);
    expect((await ap(s, { op: 'list' }, stranger)).rows).toEqual([]);
  });
});

describe('paying', () => {
  it('pays part and then the rest, over two bills, never more than owed', async () => {
    const [a, b] = [await bill(s, sup, 10000), await bill(s, sup, 5000, { date: dayOf(9) })];
    await pay(s, sup, [[a, 4000]]);
    await expect(pay(s, sup, [[a, 6001]])).rejects.toThrow(/more than is still owed/);
    await pay(s, sup, [[a, 6000], [b, 5000]]);
    expect([await settled(s, a), await settled(s, b)]).toEqual([10000, 5000]);
    await expect(pay(s, sup, [[b, 1]])).rejects.toThrow(/more than is still owed/);
    expect(await balance(s, 'payables')).toBe(0);
    expect(await balance(s, 'bank')).toBe(-15000);
    await agrees();
  });

  it('the database itself refuses an overpayment, whoever writes it', async () => {
    const a = await bill(s, sup, 100);
    await pay(s, sup, [[a, 100]]);
    const p = (await q<{ id: string }>(s, 'select id from ap_payments'))[0]!.id;
    await expect(s.db.query(`insert into ap_allocations (shop_id, ap_bill_id, ap_payment_id, amount_sen) values ($1, $2, $3, 1)`,
      [DEFAULT_SHOP, a, p])).rejects.toThrow(/check constraint/);
  });

  it('a double tap pays once; undoing gives the debt back', async () => {
    const a = await bill(s, sup);
    const once = { request_id: 'pay-1' };
    const first = await pay(s, sup, [[a, 10000]], once);
    expect((await pay(s, sup, [[a, 10000]], once)).id).toBe(first.id);
    await expect(apw(s, { op: 'cancel', id: a, reason: 'x' })).rejects.toThrow(/undo its payments/);
    await apw(s, { op: 'undo_payment', id: first.id, reason: 'wrong bill' });
    await apw(s, { op: 'undo_payment', id: first.id, reason: 'wrong bill' });
    expect(await settled(s, a)).toBe(0);
    expect(await balance(s, 'bank')).toBe(0);
    await agrees();
    await expect(s.db.query(`delete from ap_payments`)).rejects.toThrow(/never deleted/);
  });

  it('names the cash-out that paid a bill; a second payment on it is saved without one', async () => {
    await push(s.db, s.t1, 'sync_push_cash', cashAction('c1', { created_at: ago(2), kind: 'cash_out', sen: 3000, reason: 'flour' }));
    const a = await bill(s, sup, 5000);
    await pay(s, sup, [[a, 3000]], { method: 'cash_drawer', link: { kind: 'cash', id: 'c1' } });
    await pay(s, sup, [[a, 1]], { method: 'cash_drawer', link: { kind: 'cash', id: 'c1' } });
    expect(await q(s, `select movement_id, sen::int as sen from books_links`)).toEqual([{ movement_id: 'c1', sen: 3000 }]);
    await postAll(s);
    // The till is credited once, by its own record: the float (RM100) less the cash-out. The RM0.01 is in the drawer account.
    expect(await balance(s, 'cash')).toBe(7000);
    await agrees();
  });

  it('uses a credit note against bills, and keeps what is left', async () => {
    const a = await bill(s, sup, 4000);
    const c = await draft(s, sup, { kind: 'credit', total_sen: 6000, date: dayOf(5), lines: [{ account_id: await accountId(s, 'stock_bought'), amount_sen: 6000 }] });
    await apw(s, { op: 'approve', id: c.id, confirm_own: true, apply: [{ ap_bill_id: a, amount_sen: 4000 }] });
    expect([await settled(s, a), await settled(s, c.id)]).toEqual([4000, 4000]);
    await agrees();
    const b = await bill(s, sup, 5000, { date: dayOf(4) });
    await expect(apw(s, { op: 'apply_credit', id: c.id, request_id: 'x', apply: [{ ap_bill_id: b, amount_sen: 2001 }] })).rejects.toThrow(/left on the credit/);
    await apw(s, { op: 'apply_credit', id: c.id, request_id: 'y', apply: [{ ap_bill_id: b, amount_sen: 2000 }] });
    await apw(s, { op: 'apply_credit', id: c.id, request_id: 'y', apply: [{ ap_bill_id: b, amount_sen: 2000 }] });
    expect(await settled(s, b)).toBe(2000);
    await apw(s, { op: 'cancel', id: c.id, reason: 'wrong' });
    expect([await settled(s, a), await settled(s, b)]).toEqual([0, 0]);
    expect(await balance(s, 'payables')).toBe(-9000);
    await agrees();
  });

  it('ages what is due and writes a statement that can be ticked off', async () => {
    const a = await bill(s, sup, 1000, { date: dayOf(80), due_date: dayOf(75) });
    await bill(s, sup, 2000, { date: dayOf(40), due_date: dayOf(10) });
    await bill(s, sup, 4000, { date: dayOf(5), due_date: dayOf(-20) });
    await pay(s, sup, [[a, 500]], { date: dayOf(3) });
    const due = await ap(s, { op: 'due' });
    expect(due.aging).toEqual({ notDueSen: 4000, d30Sen: 2000, d60Sen: 0, d90Sen: 500, over90Sen: 0, totalSen: 6500 });
    const st = await ap(s, { op: 'statement', supplier_id: sup, from: dayOf(50), to: dayOf(0) });
    expect([st.openingSen, st.closingSen]).toEqual([1000, 6500]);
    expect(st.rows.map((r: { balanceSen: number }) => r.balanceSen)).toEqual([3000, 7000, 6500]);
    await apw(s, { op: 'tick', key: st.rows[0].key, ticked: true });
    expect((await ap(s, { op: 'statement', supplier_id: sup, from: dayOf(50), to: dayOf(0) })).rows[0].ticked).toBe(true);
    await agrees();
  });

  it('counts old debts in the opening balances, listed as bills or not', async () => {
    await write(s, { op: 'opening', amounts: { payables: 9000 } });
    expect(await payablesRow()).toMatchObject({ posSen: 9000, booksSen: 9000, diffSen: 0 });
    const old = await bill(s, sup, 6000, { date: dayOf(120) });
    expect(await payablesRow()).toMatchObject({ posSen: 9000, diffSen: 0 });
    await pay(s, sup, [[old, 6000]]);
    expect(await payablesRow()).toMatchObject({ posSen: 3000, booksSen: 3000, diffSen: 0 });
    // A journal on the account shows as a difference, never hidden.
    await write(s, { op: 'manual', request_id: 'j', reason: 'x', date: dayOf(1), lines: [
      { account: await accountId(s, 'payables'), debit_sen: 100 }, { account: await accountId(s, 'capital'), credit_sen: 100 }] });
    expect((await payablesRow()).diffSen).toBe(-100);
  });
});

describe('matching to orders and goods received', () => {
  async function received() {
    await s.db.exec(`insert into categories (id, name) values ('cap', 'C'); insert into items (id, name, category_id) values ('iap', 'Flour', 'cap');
      insert into variants (id, item_id, name, sku, price_sen, cost_sen) values ('vap', 'iap', 'Bag', 'AP1', 1000, 500)`);
    const po = await push(s.db, s.owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ variant_id: 'vap', qty: 10, unit_cost_sen: 500 }] });
    await push(s.db, s.owner, 'bo_po_transition', { id: po.id, action: 'send', base_version: po.version });
    const line = (await q<{ id: string }>(s, 'select id from purchase_order_lines where po_id = $1', [po.id]))[0]!.id;
    const rc = await push(s.db, s.owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: line, qty: 8 }] });
    return { po: po.id as string, line, receipt: rc.receiptId as string };
  }

  it('shows price and quantity differences and books the goods once', async () => {
    const r = await received();
    await postAll(s);
    expect(await balance(s, 'grni')).toBe(-4000);
    const d = await apw(s, { op: 'save', request_id: randomUUID(), supplier_id: sup, date: dayOf(0), total_sen: 4400, po_id: r.po,
      receipt_ids: [r.receipt], items: [{ po_line_id: r.line, qty: 8, unit_cost_sen: 550 }] });
    const full = await ap(s, { op: 'bill', id: d.id });
    expect(full.match).toMatchObject({ differenceSen: 400, differs: true, items: [{ orderedQty: 10, receivedQty: 8, priceDiffers: true, qtyDiffers: false }] });
    await expect(apw(s, { op: 'approve', id: d.id, confirm_own: true })).rejects.toThrow(/differs/);
    await apw(s, { op: 'approve', id: d.id, confirm_own: true, confirm_difference: true });
    await postAll(s);
    expect(await balance(s, 'grni')).toBe(0);
    expect(await balance(s, 'stock_adjust')).toBe(400);
    expect(await balance(s, 'payables')).toBe(-4400);
    await agrees();
    // The delivery is billed once; cancelling lets it be billed again.
    const again = { op: 'save', request_id: randomUUID(), supplier_id: sup, date: dayOf(0), total_sen: 4000, receipt_ids: [r.receipt] };
    await expect(apw(s, again)).rejects.toThrow(/already on another bill/);
    await apw(s, { op: 'cancel', id: d.id, reason: 'redo' });
    expect(await balance(s, 'grni')).toBe(-4000);
    await apw(s, { ...again, request_id: randomUUID() });
  });
});

describe('suppliers', () => {
  it('keeps bank details for the owner, masked for everyone else, and never in the suppliers table', async () => {
    const m = await manager(s);
    await expect(apw(s, { op: 'supplier_bank', supplier_id: sup, account_no: '123456789012' }, m)).rejects.toThrow(/only the shop owner/);
    await apw(s, { op: 'supplier_bank', supplier_id: sup, bank_name: 'Maybank', account_name: 'Tepung', account_no: '1234 5678 9012' });
    await apw(s, { op: 'supplier_details', supplier_id: sup, registration_no: 'SSM1', tin: 'C1', sst_no: 'W1', terms_days: 30 }, m);
    const info = await ap(s, { op: 'info' }, m);
    expect(info.suppliers[0]).toMatchObject({ accountNoMasked: '****9012', termsDays: 30, registrationNo: 'SSM1' });
    expect(JSON.stringify(info)).not.toContain('12345678');
    await expect(ap(s, { op: 'bank', supplier_id: sup }, m)).rejects.toThrow(/only the shop owner/);
    expect((await ap(s, { op: 'bank', supplier_id: sup })).accountNo).toBe('1234 5678 9012');
    expect(JSON.stringify(await q(s, 'select * from audit_log'))).not.toContain('1234 5678');
    const d = await draft(s, sup, { date: dayOf(10) });
    expect((await ap(s, { op: 'bill', id: d.id })).dueDate).toBe(dayOf(-20));
    for (const t of ['supplier_banks', 'ap_bills', 'ap_payments']) {
      await expect(as(s.db, s.owner, (tx) => tx.query(`select * from ${t}`))).rejects.toThrow(/permission denied/);
    }
  });
});
