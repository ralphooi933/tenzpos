// Bookkeeping slice B4: the statements against figures worked out by hand, assets and depreciation to the sen, the year end,
// the SST summary, invoiced goods, the export and who may do what.
import { beforeEach, describe, expect, it } from 'vitest';
import { ago, as, accountId, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop } from './books-kit';
import { stockAction, movement } from './fixtures';
import { addShop, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await s.db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [DEFAULT_SHOP]);
});

const look = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_reports', p);
const act = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_reports_write', p);
const exp = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_books_export', p);
const ar = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_ar_write', p);

const today = () => dayOf(0);
/** Day `d` of the month `k` months back. */
const md = (k: number, d = 10) => {
  const [y, m] = today().split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1 - k, d)).toISOString().slice(0, 10);
};
const monthEnd = (k: number) => md(k - 1, 0);
const startBooks = (k = 5, fy?: number) => write(s, { op: 'enable', start_date: md(k, 1), ...(fy ? { fy_start_month: fy } : {}) });

async function journal(date: string, lines: Array<[string, number]>) {
  const out = [];
  for (const [key, sen] of lines) out.push({ account: await accountId(s, key), debit_sen: Math.max(sen, 0), credit_sen: Math.max(-sen, 0) });
  return write(s, { op: 'manual', request_id: randomUUID(), date, reason: 'test', lines: out });
}
const rent = async () => (await q<{ id: string }>(s, `select id from books_accounts where shop_id = $1 and code = '6000'`, [DEFAULT_SHOP]))[0]!.id;
const asset = (over: Record<string, unknown> = {}) =>
  act({ op: 'asset_add', request_id: randomUUID(), name: 'Oven', category: 'equipment', bought_date: md(3), cost_sen: 120000, residual_sen: 0,
        life_months: 12, paid_from: 'bank', ...over });
const assetList = async () => (await look({ op: 'assets' })).rows;
const depreciation = async () => (await q<{ d: string; sen: string }>(s, `select e.source_date::text as d, sum(l.debit_sen - l.credit_sen) as sen
  from journal_entries e join journal_lines l on l.entry_id = e.id and l.shop_id = e.shop_id
  join books_accounts a on a.id = l.account_id and a.shop_id = l.shop_id and a.system_key = 'depreciation'
  left join journal_entries o on o.id = e.reverses and o.shop_id = e.shop_id
  where coalesce(o.source_type, e.source_type) = 'depreciation' group by 1 having sum(l.debit_sen - l.credit_sen) <> 0 order by 1`))
  .map((r) => [r.d, Number(r.sen)]);

const pl = (from: string, to: string, more: Record<string, unknown> = {}) => look({ op: 'pl', from, to, ...more });
const sheet = async (asOf = today()) => (await look({ op: 'balance', as_of: asOf })).now;
const flow = (from: string, to: string) => look({ op: 'cashflow', from, to });
const row = (b: any, key: string) => b.rows.find((r: any) => r.key === key)?.sen ?? 0;

/** The balance sheet balances, the statements agree with each other, for this span. */
async function consistent(from: string, to: string) {
  const end = await sheet(to);
  expect(end.assetsSen, `balance sheet at ${to}`).toBe(end.liabilitiesSen + end.equitySen);
  const cf = await flow(from, to);
  expect(cf.changeSen, 'cash flow total').toBe(cf.operatingSen + cf.investingSen + cf.financingSen);
  expect(cf.closingSen - cf.openingSen).toBe(cf.changeSen);
  const money = end.rows.filter((r: any) => cf.money.includes(r.id)).reduce((n: number, r: any) => n + r.sen, 0);
  expect(cf.closingSen, 'money on the balance sheet').toBe(money);
  expect((await pl(from, to)).profitSen).toBe(cf.profitSen);
}

/** For figures worked out by hand: a shop with no till, whose float would otherwise be drawer money to explain. */
const noTill = () => s.db.exec(`set session_replication_role = replica; delete from shifts; set session_replication_role = origin`);

/** The hand-worked shop: see the figures in the first test. */
async function handShop() {
  await noTill();
  await startBooks(5);
  await write(s, { op: 'opening', amounts: { cash: 100000, bank: 500000, capital: 600000 } });
  await journal(md(4), [['cash', 200000], ['sales', -200000]]);
  await journal(md(4), [['cogs', 80000], ['cash', -80000]]);
  const oven = (await asset()).id as string; // RM 1,200 from the bank, 12 months: RM 100 a month
  await write(s, { op: 'manual', request_id: randomUUID(), date: md(2), reason: 'rent', lines: [
    { account: await rent(), debit_sen: 50000, credit_sen: 0 }, { account: await accountId(s, 'bank'), debit_sen: 0, credit_sen: 50000 }] });
  await journal(md(1), [['bank', 100000], ['loans', -100000]]);
  const drawings = (await q<{ id: string }>(s, `select id from books_accounts where shop_id = $1 and code = '3100'`, [DEFAULT_SHOP]))[0]!.id;
  await write(s, { op: 'manual', request_id: randomUUID(), date: md(1), reason: 'drawings', lines: [
    { account: drawings, debit_sen: 30000, credit_sen: 0 }, { account: await accountId(s, 'cash'), debit_sen: 0, credit_sen: 30000 }] });
  await journal(md(1), [['receivables', 40000], ['sales', -40000]]);
  return oven;
}

describe('the statements of a shop worked out by hand', () => {
  it('profit and loss, balance sheet and cash flow are right to the sen', async () => {
    const oven = await handShop();
    // Sold this month for RM 700: three months charged (RM 300), worth RM 900 in the books, loss RM 200.
    await act({ op: 'asset_dispose', id: oven, date: today(), proceeds_sen: 70000, proceeds_to: 'bank' });
    await postAll(s);
    expect(await depreciation()).toEqual([[monthEnd(3), 10000], [monthEnd(2), 10000], [monthEnd(1), 10000]]);

    const p = await pl(md(5, 1), today());
    expect(p).toMatchObject({ incomeSen: 240000, costSen: 80000, expenseSen: 50000 + 30000 + 20000, profitSen: 60000 });

    const b = await sheet();
    expect([row(b, 'cash'), row(b, 'bank'), row(b, 'receivables'), row(b, 'equipment'), row(b, 'accum_depreciation')])
      .toEqual([100000 + 200000 - 80000 - 30000, 500000 - 120000 - 50000 + 100000 + 70000, 40000, 0, 0]);
    expect(b).toMatchObject({ assetsSen: 730000, liabilitiesSen: 100000, equitySen: 630000, thisProfitSen: expect.any(Number) });
    expect(b.thisProfitSen + b.earlierProfitSen).toBe(60000);

    const c = await flow(md(5, 1), today());
    expect(c).toMatchObject({ profitSen: 60000, depreciationSen: 30000, disposalSen: 20000, workingSen: -40000, operatingSen: 70000,
      investingSen: -50000, financingSen: 70000, changeSen: 90000, openingSen: 600000, closingSen: 690000 });
    await consistent(md(5, 1), today());

    // A month against the one before.
    const m = await pl(md(2, 1), monthEnd(2), { compare_from: md(3, 1), compare_to: monthEnd(3) });
    expect([m.profitSen, m.prevProfitSen]).toEqual([-60000, -10000]);
    // What is behind a figure adds up to it.
    const sales = p.rows.find((r: any) => r.key === 'sales');
    const behind = await look({ op: 'lines', from: md(5, 1), to: today(), accounts: [sales.id] });
    expect(-behind.totalSen).toBe(sales.sen);
    expect(behind.rows).toHaveLength(2);
    expect(await unbalanced(s)).toEqual([]);
  });
});

describe('fixed assets', () => {
  it('straight line adds up to the sen, also when added late, and a month is charged once', async () => {
    await startBooks(5);
    await asset({ cost_sen: 100000, life_months: 3, bought_date: md(4) });
    await postAll(s);
    expect(await depreciation()).toEqual([[monthEnd(4), 33333], [monthEnd(3), 33334], [monthEnd(2), 33333]]);
    await postAll(s);
    expect((await depreciation()).length).toBe(3);
    expect((await assetList())[0]).toMatchObject({ writtenOffSen: 100000 });
    expect(await balance(s, 'accum_depreciation')).toBe(-100000);
  });

  it('books a late asset into the next open month when its months are locked', async () => {
    await startBooks(5);
    for (const k of [5, 4, 3]) await write(s, { op: 'lock', month: md(k, 1), reason: 'done' });
    await expect(asset({ bought_date: md(3) })).rejects.toThrow(/locked/);
    await asset({ paid_from: 'already', bought_date: md(3) });
    await postAll(s);
    const rows = await q<{ e: string; late: boolean }>(s, `select entry_date::text as e, late from journal_entries
      where source_type = 'depreciation' order by source_date`);
    expect(rows).toEqual([{ e: md(2, 1), late: true }, { e: monthEnd(2), late: false }, { e: monthEnd(1), late: false }]);
    expect(await balance(s, 'equipment')).toBe(0); // already in the books: nothing booked for the purchase
    expect(await balance(s, 'depreciation')).toBe(30000);
  });

  it('a sale written down late takes back the months charged, can be undone, and a mistake is taken off whole', async () => {
    await noTill();
    await startBooks(5);
    const id = (await asset({ cost_sen: 100000, residual_sen: 10000, life_months: 7, bought_date: md(4) })).id as string;
    await postAll(s);
    // 90000 / 7: 12857, 25714, 38571, 51429
    expect((await depreciation()).map((r) => r[1])).toEqual([12857, 12857, 12857, 12858]);
    await act({ op: 'asset_dispose', id, date: md(2), proceeds_sen: 0 });
    await postAll(s);
    expect((await depreciation()).map((r) => r[1])).toEqual([12857, 12857]);
    expect(await balance(s, 'asset_disposal')).toBe(100000 - 25714);
    expect(await balance(s, 'accum_depreciation')).toBe(0);
    expect(await balance(s, 'equipment')).toBe(0);
    await expect(act({ op: 'asset_cancel', id, reason: 'x' })).rejects.toThrow(/undo the sale/);

    await act({ op: 'asset_undispose', id, reason: 'still here' });
    await postAll(s);
    expect((await depreciation()).map((r) => r[1])).toEqual([12857, 12857, 12857, 12858]);
    expect(await balance(s, 'asset_disposal')).toBe(0);
    expect(await balance(s, 'equipment')).toBe(100000);

    await act({ op: 'asset_dispose', id, date: today(), proceeds_sen: 60000, proceeds_to: 'petty' });
    await act({ op: 'asset_undispose', id, reason: 'again' });
    await act({ op: 'asset_cancel', id, reason: 'entered twice' });
    await postAll(s);
    for (const key of ['equipment', 'accum_depreciation', 'depreciation', 'bank', 'cash', 'petty_cash', 'asset_disposal']) expect(await balance(s, key), key).toBe(0);
    expect(await unbalanced(s)).toEqual([]);
  });
});

describe('the year end', () => {
  const fyNow = () => Number(today().slice(5, 7)); // the year ending at the end of last month

  async function closedShop() {
    await noTill();
    await startBooks(5, fyNow());
    await write(s, { op: 'opening', amounts: { cash: 100000, capital: 100000 } });
    await journal(md(4), [['cash', 200000], ['sales', -200000]]);
    await journal(md(2), [['cogs', 50000], ['cash', -50000]]);
    await journal(today(), [['cash', 7000], ['sales', -7000]]);
    return monthEnd(1);
  }
  const years = async () => (await look({ op: 'years' })).rows;

  it('moves the profit to kept profit, changes no statement, and is undone by the owner with a reason', async () => {
    const end = await closedShop();
    const before = [await sheet(), await sheet(end), await pl(md(5, 1), end), await flow(md(5, 1), today())];
    expect((await years())[0]).toMatchObject({ fyEnd: end, closed: false, profitSen: 150000, leftSen: 150000 });
    const m = await addUser(s.db, 'manager');
    await expect(act({ op: 'year_close', request_id: randomUUID(), fy_end: end }, m)).rejects.toThrow(/owner or the accountant/);
    const request = { op: 'year_close', request_id: randomUUID(), fy_end: end };
    expect(await act(request)).toMatchObject({ profitSen: 150000 });
    await act(request);
    expect(await balance(s, 'retained')).toBe(-150000);
    expect((await years())[0]).toMatchObject({ closed: true, leftSen: 0 });
    expect([await sheet(), await sheet(end), await pl(md(5, 1), end), await flow(md(5, 1), today())]).toEqual(before);
    await expect(journal(md(2), [['cash', 1], ['sales', -1]])).rejects.toThrow(/locked/);
    await consistent(md(5, 1), today());

    await write(s, { op: 'accountant', user_id: m });
    await expect(act({ op: 'year_undo', fy_end: end, reason: 'x' }, m)).rejects.toThrow(/only the shop owner/);
    await expect(act({ op: 'year_undo', fy_end: end, reason: ' ' })).rejects.toThrow(/reason required/);
    await act({ op: 'year_undo', fy_end: end, reason: 'a bill was missing' });
    expect(await balance(s, 'retained')).toBe(0);
    expect((await years())[0]).toMatchObject({ closed: false, leftSen: 150000 });
    await journal(md(2), [['cash', 1000], ['sales', -1000]]); // open again
    expect((await act({ op: 'year_close', request_id: randomUUID(), fy_end: end })).profitSen).toBe(151000);
    expect(await unbalanced(s)).toEqual([]);
  });

  it('a late record goes into the new year and leaves the closed one as it was', async () => {
    const end = await closedShop();
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement('in', { type: 'supplier_in', qty: 20, created_at: ago(120) })]));
    await postAll(s);
    await act({ op: 'year_close', request_id: randomUUID(), fy_end: end });
    const closed = await pl(md(5, 1), end);
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement('late', { type: 'disposal', qty: -5, created_at: `${md(2)}T04:00:00.000Z` })]));
    await postAll(s);
    expect(await pl(md(5, 1), end)).toEqual(closed);
    expect((await years())[0]).toMatchObject({ closed: true, lateCount: 1, lateSen: -1000, leftSen: 0 });
    await consistent(md(5, 1), today());

    // Someone unlocks a month and writes into the closed year: the close is brought up to date.
    await write(s, { op: 'unlock', month: md(2, 1), reason: 'forgotten' });
    await journal(md(2), [['cash', 5000], ['sales', -5000]]);
    expect((await years())[0]!.leftSen).toBe(5000);
    await act({ op: 'year_close', request_id: randomUUID(), fy_end: end });
    expect((await years())[0]!.leftSen).toBe(0);
    await act({ op: 'year_undo', fy_end: end, reason: 'redo' });
    expect(await balance(s, 'retained')).toBe(0);
  });

  it('refuses a year that has not ended', async () => {
    await startBooks(5, fyNow());
    await expect(act({ op: 'year_close', request_id: randomUUID(), fy_end: md(-11, 0) })).rejects.toThrow(/after it has ended|not a financial year/);
  });
});

describe('SST', () => {
  it('adds up invoices and credit notes beside the till, and agrees with the books', async () => {
    await s.db.query(`update settings set sst_enabled = true, sst_rate_bp = 600 where shop_id = $1`, [DEFAULT_SHOP]);
    await enable(s);
    const c = (await ar({ op: 'customer_save', request_id: randomUUID(), name: 'Maju', terms_days: 30 })).id;
    const d = (await ar({ op: 'invoice_save', request_id: randomUUID(), customer_id: c, terms_days: 30, lines: [
      { description: 'Taxed', qty_milli: 1000, unit_price_sen: 10000 },
      { description: 'Exempt', qty_milli: 1000, unit_price_sen: 5000, taxed: false }] })).id;
    await ar({ op: 'invoice_issue', id: d, version: 2 });
    await ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: d, amount_sen: 5300, reason: 'part' });
    await postAll(s);
    const out = await look({ op: 'sst', from: md(1, 1), to: today() });
    const by = (source: string, rate: number) => out.rows.find((r: any) => r.source === source && r.rateBp === rate);
    expect(by('invoice', 600)).toMatchObject({ valueSen: 10000, sstSen: 600 });
    expect(by('invoice', 0)).toMatchObject({ valueSen: 5000, sstSen: 0 });
    const cn = out.rows.filter((r: any) => r.source === 'credit_note');
    expect(cn.reduce((n: number, r: any) => n + r.sstSen, 0)).toBe(-(await q<{ n: number }>(s, `select sst_sen::int as n from ar_credit_notes`))[0]!.n);
    expect(cn.reduce((n: number, r: any) => n + r.valueSen + r.sstSen, 0)).toBe(-5300);
    expect(out.booksSstSen).toBe(out.rows.reduce((n: number, r: any) => n + r.sstSen, 0));
  });
});

describe('goods on an invoice', () => {
  let c: string;
  beforeEach(async () => {
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement('in', { type: 'supplier_in', qty: 10, created_at: ago(5) })]));
    await enable(s);
    c = (await ar({ op: 'customer_save', request_id: randomUUID(), name: 'Maju', terms_days: 30 })).id;
  });
  const save = async (qty: number, variant = 'v1', over: Record<string, unknown> = {}) =>
    (await ar({ op: 'invoice_save', request_id: randomUUID(), customer_id: c, terms_days: 30,
      lines: [{ description: 'Loaf', qty_milli: qty, unit_price_sen: 450, variant_id: variant }], ...over })).id as string;
  const onHand = async (variant = 'v1') =>
    Number((await q(s, `select coalesce(sum(qty), 0) as n from stock_movements where shop_id = $1 and variant_id = $2`, [DEFAULT_SHOP, variant]))[0].n);
  const note = (invoice: string, sen: number, over: Record<string, unknown> = {}) =>
    ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: invoice, amount_sen: sen, reason: 'back', ...over });
  async function agrees() {
    expect(await postAll(s)).toBe(0);
    const rows = (await read(s, { op: 'check', from: dayOf(30), to: today() })).rows;
    expect(rows.find((r: any) => r.key === 'stock')).toMatchObject({ diffSen: 0 });
    expect(await unbalanced(s)).toEqual([]);
  }

  it('takes stock out once, books the cost, and a credit note puts it back', async () => {
    const id = await save(3000);
    expect(await onHand()).toBe(10);
    await ar({ op: 'invoice_issue', id, version: 2 });
    await ar({ op: 'invoice_issue', id, version: 2 });
    expect(await onHand()).toBe(7);
    await agrees();
    expect(await balance(s, 'cogs')).toBe(600);
    expect(await balance(s, 'stock_adjust')).toBe(0);
    expect((await look({ op: 'invoice_stock', id })).rows).toMatchObject([{ variantId: 'v1', stockQty: 3, taken: true, backQty: 0 }]);
    await note(id, 450, { returns: [{ line_no: 1, qty_milli: 1000 }] });
    expect(await onHand()).toBe(8);
    await expect(note(id, 450, { returns: [{ line_no: 1, qty_milli: 3000 }] })).rejects.toThrow(/more goods cannot come back/);
    expect(await onHand()).toBe(8);
    await ar({ op: 'invoice_cancel', request_id: randomUUID(), invoice_id: id, reason: 'all back' });
    expect(await onHand()).toBe(10);
    await agrees();
    expect(await balance(s, 'cogs')).toBe(0);
  });

  it('refuses more than there is unless told to go ahead, and leaves stock alone on a draft or with keep_goods', async () => {
    const id = await save(12000);
    await expect(ar({ op: 'invoice_issue', id, version: 2 })).rejects.toThrow(/not enough stock of Whole \(there is 10\)/);
    expect(await onHand()).toBe(10);
    expect((await q(s, `select status from ar_invoices where id = $1`, [id]))[0].status).toBe('draft');
    await ar({ op: 'invoice_issue', id, version: 2, allow_short: true });
    expect(await onHand()).toBe(-2);
    await ar({ op: 'invoice_cancel', request_id: randomUUID(), invoice_id: id, reason: 'kept', keep_goods: true });
    expect(await onHand()).toBe(-2);
    const gone = await save(1000);
    await ar({ op: 'invoice_delete', id: gone });
    expect(await q(s, `select 1 from ar_line_items where ar_invoice_id = $1`, [gone])).toEqual([]);
  });

  it('handles weighed and made-to-order items and needs the outlet when there are two', async () => {
    await s.db.query(`insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by)
      values ($1, 'w1', 'W', 'i1', 'c1', 'Flour', 500, 300, 'kg')`, [DEFAULT_SHOP]);
    await s.db.query(`insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen, made_to_order)
      values ($1, 'm1', 'M', 'i1', 'c1', 'Toast', 500, 120, true)`, [DEFAULT_SHOP]);
    const w = await save(1500, 'w1');
    await ar({ op: 'invoice_issue', id: w, version: 2, allow_short: true });
    expect(await onHand('w1')).toBe(-1500);
    await expect(save(1500)).rejects.toThrow(/whole pieces/);
    const m = await save(2000, 'm1');
    await ar({ op: 'invoice_issue', id: m, version: 2 });
    await postAll(s);
    expect(await balance(s, 'cogs')).toBe(450 + 240);
    expect(await balance(s, 'made')).toBe(-240);
    await s.db.query(`insert into outlets (shop_id, name, code) values ($1, 'Two', 'TWO')`, [DEFAULT_SHOP]);
    const two = await save(1000);
    await expect(ar({ op: 'invoice_issue', id: two, version: 2 })).rejects.toThrow(/outlet required/);
    const outlet = (await q<{ id: string }>(s, `select id from outlets where shop_id = $1 and code = 'MAIN'`, [DEFAULT_SHOP]))[0]!.id;
    await ar({ op: 'invoice_issue', id: two, version: 2, outlet_id: outlet });
    expect(await onHand()).toBe(9);
  });
});

describe('the export and who may do what', () => {
  beforeEach(() => handShop());

  it('gives the accounts, journal and balances, audited, also to a lapsed shop', async () => {
    await s.db.query(`update shops set trial_ends_at = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    const sum = await exp({ op: 'summary', from: md(5, 1), to: today() });
    const accounts = sum.accounts as Array<{ closingSen: number; debitSen: number; creditSen: number; openingSen: number }>;
    expect(accounts.reduce((n, a) => n + a.closingSen, 0)).toBe(0);
    const page = await exp({ op: 'journal', from: md(5, 1), to: today(), after: 0 });
    expect(page.rows.length).toBe(sum.lines);
    expect(page.more).toBe(false);
    expect((await look({ op: 'balance', as_of: today() })).now.assetsSen).toBeGreaterThan(0);
    await expect(act({ op: 'asset_add', request_id: randomUUID(), name: 'x', category: 'equipment', bought_date: today(), cost_sen: 1, life_months: 1, paid_from: 'cash' })).rejects.toThrow();
    expect((await q(s, `select count(*)::int as n from audit_log where action = 'books.export'`))[0].n).toBe(2);
  });

  it('refuses people without the permission, lets the accountant in, and keeps shops apart', async () => {
    const m = await addUser(s.db, 'manager');
    await s.db.query(`insert into shop_roles (shop_id, id, name, permissions) values ($1, 'none', 'None', '{}')`, [DEFAULT_SHOP]);
    await s.db.query(`update shop_members set role_id = 'none' where user_id = $1`, [m]);
    const args = { op: 'summary', from: md(5, 1), to: today() };
    await expect(exp(args, m)).rejects.toThrow(/no permission/);
    await expect(look({ op: 'assets' }, m)).rejects.toThrow(/no permission/);
    await expect(exp(args, s.t1)).rejects.toThrow();
    await write(s, { op: 'accountant', user_id: m });
    expect((await exp(args, m)).lines).toBeGreaterThan(0);
    await expect(as(s.db, s.owner, (tx) => tx.query(`select * from fixed_assets`))).rejects.toThrow(/permission denied/);

    const other = await addShop(s.db);
    const them = await addUser(s.db, 'owner', undefined, other);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [other]);
    await push(s.db, them, 'bo_books_write', { op: 'enable', start_date: md(5, 1) });
    const theirs = await exp(args, them);
    expect(theirs.lines).toBe(0);
    const oven = (await assetList())[0]!;
    await expect(act({ op: 'asset_cancel', id: oven.id, reason: 'x' }, them)).rejects.toThrow(/no such item/);
  });
});

describe.each([11, 12, 13])('random bookkeeping (seed %i)', (seed) => {
  it('the balance sheet balances, profit is the change in equity and cash flow the change in money', async () => {
    let a = seed;
    const next = (n: number) => {
      a = (a * 48271) % 2147483647;
      return a % n;
    };
    await startBooks(5, 1 + next(12));
    const keys = ['cash', 'bank', 'sales', 'cogs', 'loans', 'capital', 'receivables', 'payables', 'inventory', 'sst', 'equipment', 'depreciation', 'other_income', 'retained', 'drawer_open', 'card_clearing'];
    await write(s, { op: 'opening', amounts: { cash: next(100000), bank: next(100000), inventory: next(50000), loans: next(20000), capital: next(50000) } });
    const assets: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const day = [md(next(5) + 1, 1 + next(28)), today()][next(8) === 0 ? 1 : 0]!;
      if (next(8) === 0) {
        assets.push((await asset({ bought_date: md(1 + next(5), 1), cost_sen: 1000 + next(900000), residual_sen: next(999), life_months: 1 + next(30), paid_from: ['bank', 'petty', 'own', 'already'][next(4)] })).id);
        continue;
      }
      const one = keys[next(keys.length)]!;
      let two = keys[next(keys.length)]!;
      if (two === one) two = keys[(keys.indexOf(one) + 1) % keys.length]!;
      const sen = 1 + next(500000);
      await journal(day, [[one, sen], [two, -sen]]);
    }
    for (const id of assets.filter(() => next(2) === 0)) {
      const sold = next(3) === 0 ? 0 : 1 + next(500000);
      await act({ op: 'asset_dispose', id, date: today(), proceeds_sen: sold, proceeds_to: sold ? 'bank' : 'none' });
    }
    await postAll(s);

    const spans: Array<[string, string]> = [[md(5, 1), today()], [md(3, 1), monthEnd(2)], [md(1, 1), today()], [md(4, 15), md(1, 3)]];
    const equityOwner = async (to: string) => {
      const b = await sheet(to);
      return b.assetsSen - b.liabilitiesSen;
    };
    const check = async () => {
      for (const [from, to] of spans) await consistent(from, to);
      // Profit is what equity changed by, less what the owner put in or took out in equity accounts.
      for (const [from, to] of spans.slice(1)) {
        const day = new Date(`${from}T00:00:00Z`);
        day.setUTCDate(day.getUTCDate() - 1);
        const moved = (await q<{ n: string }>(s, `select coalesce(sum(l.credit_sen - l.debit_sen), 0) as n from journal_entries e
          join journal_lines l on l.entry_id = e.id and l.shop_id = e.shop_id join books_accounts b on b.id = l.account_id and b.shop_id = l.shop_id
          where b.type = 'equity' and e.source_type not in ('year_close', 'reversal') and e.entry_date between $1 and $2`, [from, to]))[0]!.n;
        expect((await equityOwner(to)) - (await equityOwner(day.toISOString().slice(0, 10))) - Number(moved), `${from}..${to}`).toBe((await pl(from, to)).profitSen);
      }
    };
    await check();
    const before = await sheet();
    const years = (await look({ op: 'years' })).rows;
    for (const y of years) await act({ op: 'year_close', request_id: randomUUID(), fy_end: y.fyEnd });
    expect(await sheet()).toEqual(before);
    await check();
    expect(await unbalanced(s)).toEqual([]);
  });
});
