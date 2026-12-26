// Findings 2, 3, 6: bills dated before the start, the start date moving, and who may change the opening balances.
import { beforeEach, describe, expect, it } from 'vitest';
import { ago, balance, booksShop, closeFixtureShift, dayOf, enable, push, q, randomUUID, read, unbalanced, write, type BooksShop } from './books-kit';
import { ap, apw, draft, limit, manager, pay, supplier } from './books-ap-kit';
import { sharedServer } from './harness';
import { bal, billFor, calls, deliveries, postAll } from './books-refix-kit';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
// The fixture's shift is closed before any start used here: left open it would run over the start, and its float would be
// part of the books' cash (books-drawer-start.test.ts).
beforeEach(async () => { s = await booksShop(server()); await closeFixtureShift(s); });
const { money, look, ar, asset, close, till } = calls(() => s);
const id = () => ({ request_id: randomUUID() });
const checkRows = async () => (await read(s, { op: 'check', from: dayOf(60), to: dayOf(0) })).rows.filter((x: any) => x.diffSen !== 0);
/** A credit note for a supplier, approved, set off against bills. */
const credit = async (sup: string, days: number, sen: number, apply: Array<[string, number]> = [], user = s.owner) => {
  const d = await draft(s, sup, { kind: 'credit', date: dayOf(days), total_sen: sen, lines: [{ account_id: (await q<{ id: string }>(s, `select id from books_accounts where system_key = 'stock_bought'`))[0]!.id, amount_sen: sen }] });
  await apw(s, { op: 'approve', id: d.id, confirm_own: true, confirm_duplicate: true, apply: apply.map(([b, x]) => ({ ap_bill_id: b, amount_sen: x })) }, user);
  return d.id as string;
};

describe('a bill dated before the start, delivered in parts, partly paid before', () => {
  it('owes the right amount at every step, whatever the order', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    // RM40 arrived before the start, RM60 after.
    const d = await deliveries(s, sup, [[8, 15], [12, 8]]);
    const b = await billFor(s, sup, d, 14);
    await postAll(s);
    // The opening payables say RM40.
    await write(s, { op: 'opening', amounts: { payables: 4000, inventory: 4000 } });
    expect(await bal(s, 'payables', 'grni')).toEqual({ payables: -10000, grni: 0 });
    const p1 = await pay(s, sup, [[b, 5000]], { date: dayOf(12) }); // RM10 more than the old part
    await postAll(s);
    // Now nothing of the old part is owed on day 10: the opening is entered again without it.
    await write(s, { op: 'opening', amounts: { inventory: 4000 } });
    expect(await bal(s, 'payables', 'grni')).toEqual({ payables: -5000, grni: 0 });
    expect(await checkRows()).toEqual([]);
    await apw(s, { op: 'undo_payment', id: p1.id, reason: 'x' });
    await write(s, { op: 'opening', amounts: { payables: 4000, inventory: 4000 } });
    const p2 = await pay(s, sup, [[b, 10000]], { date: dayOf(2) });
    await postAll(s);
    expect(await bal(s, 'payables', 'grni')).toEqual({ payables: 0, grni: 0 });
    await apw(s, { op: 'undo_payment', id: p2.id, reason: 'x' });
    await enable(s, 30);
    await postAll(s);
    expect(await bal(s, 'payables', 'grni', 'inventory', 'opening_difference')).toEqual({ payables: -10000, grni: 0, inventory: 10000, opening_difference: 0 });
    await enable(s, 40);
    await postAll(s);
    expect(await bal(s, 'payables', 'grni', 'inventory', 'opening_difference')).toEqual({ payables: -10000, grni: 0, inventory: 10000, opening_difference: 0 });
    await apw(s, { op: 'cancel', id: b, reason: 'x' });
    await postAll(s);
    expect(await bal(s, 'payables', 'grni')).toEqual({ payables: 0, grni: -10000 });
    expect(await unbalanced(s)).toEqual([]);
    expect(await checkRows()).toEqual([]);
  });
  it('is right with credit notes on both sides of the start', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    const b = await billFor(s, sup, await deliveries(s, sup, [[20, 8]]), 14);
    const c1 = await credit(sup, 13, 2000, [[b, 2000]]);
    await credit(sup, 4, 3000, [[b, 3000]]);
    await postAll(s);
    expect(await bal(s, 'payables')).toEqual({ payables: -5000 });
    expect(await checkRows()).toEqual([]);
    await apw(s, { op: 'cancel', id: c1, reason: 'x' });
    await postAll(s);
    expect(await bal(s, 'payables')).toEqual({ payables: -7000 });
    await enable(s, 30);
    await postAll(s);
    expect(await bal(s, 'payables', 'opening_difference')).toEqual({ payables: -7000, opening_difference: 0 });
    expect(await checkRows()).toEqual([]);
  });
  it('is right when the payment before the start is undone while books are off, or the first month is locked', async () => {
    await enable(s, 40);
    const sup = await supplier(s);
    const b = await billFor(s, sup, await deliveries(s, sup, [[20, 38]]), 45);
    const p = await pay(s, sup, [[b, 10000]], { date: dayOf(42) });
    await postAll(s);
    expect(await bal(s, 'payables')).toEqual({ payables: 0 });
    await write(s, { op: 'disable' });
    await apw(s, { op: 'undo_payment', id: p.id, reason: 'x' });
    const p2 = await pay(s, sup, [[b, 4000]], { date: dayOf(42) });
    await enable(s, 40);
    await postAll(s);
    expect(await bal(s, 'payables', 'opening_difference')).toEqual({ payables: -6000, opening_difference: -4000 });
    const month = dayOf(40).slice(0, 7);
    if (month === dayOf(0).slice(0, 7)) return;
    await write(s, { op: 'lock', month: `${month}-01`, reason: 'done' });
    const before = await q(s, `select count(*) as n from journal_entries where to_char(entry_date, 'YYYY-MM') = $1`, [month]);
    await apw(s, { op: 'undo_payment', id: p2.id, reason: 'x' });
    await postAll(s);
    expect(await q(s, `select count(*) as n from journal_entries where to_char(entry_date, 'YYYY-MM') = $1`, [month])).toEqual(before);
    expect(await bal(s, 'payables', 'opening_difference', 'grni')).toEqual({ payables: -10000, opening_difference: 0, grni: 0 });
    // Refused as a whole while the month is locked.
    const all = await q(s, 'select id from journal_entries order by id');
    await expect(enable(s, 60)).rejects.toThrow(/locked/);
    expect(await q(s, 'select id from journal_entries order by id')).toEqual(all);
    expect((await q(s, 'select start_date::text as d from books_settings'))[0].d).toBe(dayOf(40));
  });
});

describe('other records when the start moves earlier', () => {
  it('customer money before the old start, applied and cancelled after, with its bank line', async () => {
    await enable(s, 10);
    const bank = (await money({ op: 'bank_add', ...id(), name: 'Maybank' })).id;
    const c = (await ar({ op: 'customer_save', ...id(), name: 'Maju', terms_days: 30 })).id;
    const inv = (await ar({ op: 'invoice_save', ...id(), customer_id: c, terms_days: 30, lines: [{ description: 'Cakes', qty_milli: 1000, unit_price_sen: 5000 }] })).id;
    await ar({ op: 'invoice_issue', id: inv, version: 2, date: dayOf(3) });
    const r = await ar({ op: 'receipt', ...id(), customer_id: c, date: dayOf(20), method: 'cheque', amount_sen: 5000, bank_account_id: bank, allocations: [] });
    await ar({ op: 'apply', ...id(), receipt_id: r.id, invoice_id: inv, sen: 5000 });
    await postAll(s);
    expect(await bal(s, 'receivables', 'opening_difference')).toEqual({ receivables: 0, opening_difference: 5000 });
    await ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'bounced' });
    await postAll(s);
    await money({ op: 'statement_import', bank_account_id: bank, rows: [{ date: dayOf(0), description: 'bounced', amount_sen: -5000 }] });
    const k = await look({ op: 'bank_check', bank_account_id: bank, date: dayOf(0) });
    await money({ op: 'match', pairs: [{ bank_line_id: k.bankLines[0].id, journal_line_ids: [k.bookLines[0].id] }] });
    await enable(s, 30);
    await postAll(s);
    expect(await bal(s, 'receivables', 'opening_difference', 'customer_advances', 'bank')).toEqual({ receivables: 5000, opening_difference: 0, customer_advances: 0, bank: 0 });
    expect(await q(s, 'select 1 from bank_matches where removed_at is null')).toHaveLength(1);
    expect(await checkRows()).toEqual([]);
  });
  it('equipment already owned and sold keeps its bank match and the right figures', async () => {
    await enable(s, 40);
    const bank = (await money({ op: 'bank_add', ...id(), name: 'Maybank' })).id;
    const x = await asset({ op: 'asset_add', ...id(), name: 'Oven', category: 'equipment', bought_date: dayOf(300), cost_sen: 12000, residual_sen: 0, life_months: 12, paid_from: 'already' });
    await asset({ op: 'asset_dispose', id: x.id, date: dayOf(1), proceeds_sen: 5000, proceeds_to: 'bank' });
    await money({ op: 'statement_import', bank_account_id: bank, rows: [{ date: dayOf(1), description: 'oven', amount_sen: 5000 }] });
    const k = await look({ op: 'bank_check', bank_account_id: bank, date: dayOf(0) });
    await money({ op: 'match', pairs: [{ bank_line_id: k.bankLines[0].id, journal_line_ids: [k.bookLines[0].id] }] });
    await enable(s, 80);
    await postAll(s);
    expect(await bal(s, 'accum_depreciation', 'bank', 'equipment')).toEqual({ accum_depreciation: 0, bank: 5000, equipment: -12000 });
    expect(await unbalanced(s)).toEqual([]);
    expect(await q(s, 'select 1 from bank_matches where removed_at is null')).toHaveLength(1);
  });
});

describe('equipment paid from a chosen bank account', () => {
  it('is saved (the shop has two accounts)', async () => {
    await enable(s, 40);
    await money({ op: 'bank_add', ...id(), name: 'Maybank' });
    const second = (await money({ op: 'bank_add', ...id(), name: 'CIMB' })).id;
    const r = await asset({ op: 'asset_add', ...id(), name: 'Oven', category: 'equipment', bought_date: dayOf(3), cost_sen: 12000, residual_sen: 0, life_months: 12, paid_from: 'bank', bank_account_id: second }).then(() => 'ok', (e) => String(e));
    expect(r).toBe('ok');
  });
});

describe('a manager with only bookkeeping', () => {
  it('cannot reach the owner\'s money or the opening balances by any call', async () => {
    await enable(s, 10);
    const sup = await supplier(s);
    const b = await billFor(s, sup, await deliveries(s, sup, [[20, 8]]), 14);
    await till('c1', 'cash_out', 3000, 2);
    const own = await money({ op: 'expense_add', ...id(), date: dayOf(2), amount_sen: 100, category: 'supplies', paid_from: 'own' });
    const c = await draft(s, sup, { kind: 'credit', date: dayOf(13), total_sen: 2000, lines: [{ account_id: (await q<{ id: string }>(s, `select id from books_accounts where system_key = 'stock_bought'`))[0]!.id, amount_sen: 2000 }] });
    await postAll(s);
    const before = await bal(s, 'capital', 'drawings', 'opening_difference');
    const m = await manager(s);
    await limit(s, m, ['bookkeeping']);
    const tries: Record<string, () => Promise<any>> = {
      own: () => money({ op: 'expense_add', ...id(), date: dayOf(2), amount_sen: 100, category: 'supplies', paid_from: 'own' }, m),
      cancelOwn: () => money({ op: 'expense_cancel', id: own.id, reason: 'x' }, m),
      sorted: () => money({ op: 'move_add', ...id(), date: dayOf(1), amount_sen: 3000, from: 'cash', to: 'owner', link: { kind: 'cash', id: 'c1' } }, m),
      capital: () => money({ op: 'move_add', ...id(), date: dayOf(1), amount_sen: 3000, from: 'owner', to: 'bank' }, m),
      asset: () => asset({ op: 'asset_add', ...id(), name: 'X', category: 'equipment', bought_date: dayOf(1), cost_sen: 2000, residual_sen: 0, life_months: 12, paid_from: 'own' }, m),
      start: () => write(s, { op: 'enable', start_date: dayOf(40) }, m),
      payBefore: () => apw(s, { op: 'pay', ...id(), supplier_id: sup, method: 'bank', date: dayOf(12), allocations: [{ ap_bill_id: b, amount_sen: 1000 }] }, m),
      creditBefore: () => apw(s, { op: 'approve', id: c.id, confirm_duplicate: true, apply: [{ ap_bill_id: b, amount_sen: 2000 }] }, m),
      applyBefore: async () => { await apw(s, { op: 'approve', id: c.id, confirm_duplicate: true, confirm_own: true }); return apw(s, { op: 'apply_credit', id: c.id, apply: [{ ap_bill_id: b, amount_sen: 2000 }] }, m); },
    };
    const got: Record<string, string> = {};
    for (const [k, f] of Object.entries(tries)) got[k] = await f().then(() => 'ACCEPTED', (e) => String(e.message ?? e).slice(0, 30));
    await postAll(s);
    got.openingDifference = `${before.opening_difference} then ${(await bal(s, 'opening_difference')).opening_difference}`;
    expect(Object.entries(got).filter(([, v]) => v === 'ACCEPTED').map(([k]) => k), JSON.stringify(got)).toEqual([]);
    expect(await bal(s, 'capital', 'drawings', 'opening_difference')).toEqual(before);
  });
});

describe('the start screen', () => {
  it('keeps every private function of these files closed to everyone', async () => {
    const names = ['books_till_day', 'books_drawer_key', 'books_office_key', 'books_start_check', 'books_start_moved', 'books_redo', 'books_equity_gate', 'books_before_start', 'books_max_sen',
      'ap_opening_part', 'ap_prepaid', 'ap_redo_predated', 'ap_writes_opening', 'ap_gate_credit', 'ap_drop_pending', 'ap_photo_usage', 'ap_store_photo', 'ap_photo_guard',
      'books_shift_end', 'books_after_sen', 'books_after', 'books_shift_gaps', 'books_records', 'books_items', 'books_link',
      'books_pending_drawer_redo', 'books_post_drawer_redo', 'books_pending_shift_gap', 'books_post_shift_gap', 'ar_unallocate', 'ar_receipt_account', 'on_device', 'photo_removable', 'import_done_job'];
    const rows = await q<{ name: string; anon: boolean; auth: boolean; path: boolean }>(s, `
      select p.proname as name, has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as auth, coalesce(p.proconfig::text like '%search_path%', false) as path
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname = any($1)`, [names]);
    expect(new Set(rows.map((r) => r.name))).toEqual(new Set(names));
    expect(rows.filter((r) => r.anon || r.auth || !r.path)).toEqual([]);
    expect(await q(s, `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
      and p.proname = any ('{bo_ap_photo,bo_books_export,bo_ap_photo_prune,bo_import_photo,bo_import_photos,bo_import_limits,bo_ap_write,bo_money_write,bo_reports_write,bo_books_write}')
      and has_function_privilege('anon', p.oid, 'execute')`)).toEqual([]);
  });
});
