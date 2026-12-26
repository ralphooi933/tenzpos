// What an adversarial review of the books found, kept as tests of the right behaviour.
import { beforeEach, describe, expect, it } from 'vitest';
import { shiftAction } from './fixtures';
import { ago, balance, booksShop, dayOf, enable, postAll, push, q, randomUUID, write, type BooksShop, type Json } from './books-kit';
import { ap, apw, bill, limit, manager, pay, supplier } from './books-ap-kit';
import { sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => { s = await booksShop(server()); });
const money = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_money_write', p);
const owed = async () => (await ap(s, { op: 'due' })).aging.totalSen as number;
const bal = async () => Object.fromEntries(await Promise.all(['payables', 'grni', 'inventory', 'opening_difference', 'cash', 'cash_over_short', 'petty_cash', 'capital']
  .map(async (k) => [k, await balance(s, k).catch(() => null)])));

async function delivery(sup: string, daysAgo: number) {
  await s.db.exec(`insert into categories (id, name) values ('cap', 'C'); insert into items (id, name, category_id) values ('iap', 'Flour', 'cap');
    insert into variants (id, item_id, name, sku, price_sen, cost_sen) values ('vap', 'iap', 'Bag', 'AP1', 1000, 500)`);
  const po = await push(s.db, s.owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ variant_id: 'vap', qty: 20, unit_cost_sen: 500 }] }) as any;
  await push(s.db, s.owner, 'bo_po_transition', { id: po.id, action: 'send', base_version: po.version });
  const line = (await q<{ id: string }>(s, 'select id from purchase_order_lines where po_id = $1', [po.id]))[0]!.id;
  const rc = await push(s.db, s.owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: line, qty: 20 }] }) as any;
  // Test clock: the delivery happened some days ago.
  await s.db.exec(`set session_replication_role = replica`);
  await s.db.query(`update purchase_receipts set received_at = $1 where id = $2`, [ago(daysAgo), rc.receiptId]);
  await s.db.query(`update stock_movements set created_at = $1 where variant_id = 'vap'`, [ago(daysAgo)]);
  await s.db.exec(`set session_replication_role = origin`);
  return { po: po.id as string, receipt: rc.receiptId as string, line };
}
const matched = async (sup: string, r: { po: string; receipt: string; line: string }, date: string) => {
  const d = await apw(s, { op: 'save', request_id: randomUUID(), supplier_id: sup, date, total_sen: 10000, po_id: r.po, receipt_ids: [r.receipt],
    items: [{ po_line_id: r.line, qty: 20, unit_cost_sen: 500 }] });
  await apw(s, { op: 'approve', id: d.id, confirm_own: true });
  return d.id as string;
};

describe('A start date moved earlier', () => {
  it('a delivery before the first start date is owed once', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    await matched(sup, await delivery(sup, 20), dayOf(5));
    await postAll(s);
    await write(s, { op: 'disable' }).catch((e) => console.log('disable', String(e)));
    await enable(s, 30);
    await postAll(s);
    const b = await bal();
    expect(b.payables! + b.grni!).toBe(-10000);
  });
  it('supplier paid from the drawer before the start date', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    const b1 = await bill(s, sup, 10000, { date: dayOf(20) });
    await postAll(s);
    await pay(s, sup, [[b1, 10000]]);
    await postAll(s);
    await write(s, { op: 'disable' }).catch(() => {});
    await enable(s, 30);
    await postAll(s);
    expect(await balance(s, 'payables')).toBe(0);
  });
});

describe('B bill dated before the start, delivery after', () => {
  it('leaves one debt', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    const id = await matched(sup, await delivery(sup, 8), dayOf(12));
    await postAll(s);
    await pay(s, sup, [[id, 10000]]);
    await postAll(s);
    const b = await bal();
    expect([b.payables, b.grni]).toEqual([0, 0]);
  });
});

describe('C expense from the drawer with no till cash-out', () => {
  it('is saved at once, and the till alone moves the cash', async () => {
    await enable(s, 90);
    const p = { op: 'expense_add', date: dayOf(1), amount_sen: 3000, category: 'supplies', paid_from: 'drawer' };
    await push(s.db, s.t1, 'sync_push_shift', shiftAction({ id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 10000,
      closed_at: ago(1), closed_by: 'stf1', counted_cash_sen: 7000, expected_cash_sen: 10000, edited_by: null }, 1));
    await postAll(s);
    const before = (await bal()).cash;
    await money({ ...p, request_id: randomUUID() });
    await postAll(s);
    const b = await bal();
    expect([b.cash, b.cash_over_short]).toEqual([before, 0]);
    expect(await q(s, `select sum(l.debit_sen - l.credit_sen)::int as n from journal_lines l join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id
      where a.code = '6070'`)).toEqual([{ n: 3000 }]);
  });
});

describe('D receipt photo that was never sent', () => {
  it('does not mark the expense as having its photo for good', async () => {
    await enable(s, 90);
    await s.db.exec(`update app.deployment_config set bill_files = true`);
    const x = await money({ op: 'expense_add', request_id: randomUUID(), date: dayOf(2), amount_sen: 3000, category: 'supplies', paid_from: 'own' });
    const forged = await money({ op: 'expense_photo', id: x.id, request_id: randomUUID(), mime: 'image/jpeg', quality: 'good', file: { size: 5000, sha256: 'a'.repeat(64) } }).catch((e) => String(e));
    const list = await push(s.db, s.owner, 'bo_money', { op: 'expenses', from: dayOf(30), to: dayOf(0) }).catch((e) => String(e));
    const real = await money({ op: 'expense_photo', id: x.id, request_id: randomUUID(), mime: 'image/jpeg', quality: 'good', file: { size: 6000, sha256: 'b'.repeat(64) } }).catch((e) => String(e));
    await s.db.exec(`update app.deployment_config set bill_files = false`);
    expect(JSON.stringify(real)).not.toMatch(/already has its photo/);
  });
});

describe('H opening balances by a manager', () => {
  it('needs the journal right', async () => {
    await enable(s, 60);
    const m = await manager(s);
    await limit(s, m, ['bookkeeping']);
    const direct = await write(s, { op: 'opening', amounts: { bank: 99900 } }, m).then(() => 'ok', (e) => String(e));
    const viaMove = await money({ op: 'move_add', request_id: randomUUID(), date: dayOf(60), amount_sen: 99900, from: 'opening', to: 'petty' }, m).then(() => 'ok', (e) => String(e));
    expect(direct).toMatch(/rejected/);
    expect(viaMove).toMatch(/rejected/);
  });
});

describe('G very large bill total', () => {
  it('is refused in the contract words', async () => {
    await enable(s, 60);
    const sup = await supplier(s);
    const e = await apw(s, { op: 'save', request_id: randomUUID(), kind: 'bill', supplier_id: sup, number: 'X', date: dayOf(1), total_sen: 200_000_000_000 }).then(() => 'ok', (x) => String(x));
    expect(e).toMatch(/rejected: /);
  });
});
