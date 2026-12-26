// Random trading over every part of the books together: sales, refunds, till cash, supplier bills and payments, invoices and
// receipts, expenses, money moved, bank statements, months locked, undos and late records, in random order. After each run
// every entry balances and every "Check the books" line agrees.
import { beforeEach, describe, expect, it } from 'vitest';
import { refundLineAmount } from '../../src/domain/refunds';
import { approve, cashAction, movement, shiftAction, stockAction, type Json } from './fixtures';
import {
  ago, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop,
} from './books-kit';
import { ap, apw, draft, supplier } from './books-ap-kit';
import { sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await s.db.exec(`insert into categories (id, name) values ('cap', 'C'); insert into items (id, name, category_id) values ('iap', 'Flour', 'cap');
    insert into variants (id, item_id, name, sku, price_sen, cost_sen) values ('vap', 'iap', 'Bag', 'AP1', 1000, 500)`);
  await s.db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [DEFAULT_SHOP]);
  await s.db.query(`update settings set business_name = 'Kedai Aina', sst_enabled = true, sst_rate_bp = 600, sst_no = 'S-1' where shop_id = $1`, [DEFAULT_SHOP]);
});

/** A small seeded generator, so a failure can be run again. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    one: <T,>(list: T[]) => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}

const round5 = (n: number) => Math.round(n / 5) * 5;
const money = (p: Json): Promise<any> => push(s.db, s.owner, 'bo_money_write', p);
const look = (p: Json): Promise<any> => push(s.db, s.owner, 'bo_money', p);
const ar = (p: Json): Promise<any> => push(s.db, s.owner, 'bo_ar_write', p);
const arLook = (p: Json): Promise<any> => push(s.db, s.owner, 'bo_ar', p);

describe.each([1, 2, 3, 4])('random trading over every part (seed %i)', (seed) => {
  it('always balances and agrees', async () => {
    const r = random(seed);
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement(`in-${seed}`, { type: 'supplier_in', qty: 1000, created_at: ago(70) })]));
    // The books start part-way through the records and are moved earlier now and then.
    let startDays = 40;
    await enable(s, startDays);
    const shorts: Array<{ id: string; days: number; counted: number; version: number }> = [];
    /** What the till saw that nothing explains yet. */
    const unexplained = async () => (await look({ op: 'drawer' })).items as Array<{ kind: string; id: string; sen: number; openSen: number }>;
    const shortages = async () => (await unexplained()).filter((i) => i.kind === 'count' && i.sen < 0).map((i) => ({ id: i.id, sen: i.openSen }));
    const linkTo = (kind: string, id: string) => ({ link: { kind, id } });
    const closeShort = (x: { id: string; days: number; counted: number; version: number }) => push(s.db, s.t1, 'sync_push_shift', shiftAction({
      id: x.id, device_id: 'T1', opened_at: ago(x.days + 1), opened_by: 'stf1', opening_float_sen: 0, closed_at: ago(x.days), closed_by: 'stf1',
      counted_cash_sen: x.counted, expected_cash_sen: 20000, edited_by: x.version > 1 ? 'own1' : null,
    }, x.version === 1 ? undefined : x.version - 1));
    const banks: string[] = [];
    for (const name of ['Maybank', 'CIMB']) banks.push((await money({ op: 'bank_add', request_id: randomUUID(), name })).id);
    await s.db.query(`insert into events (id, shop_id, device_id, name, starts_on, ends_on, status, started_at, ended_at) values ('ev1', $1, 'T1', 'Bazaar', $2, $3, 'ended', now(), now())`,
      [DEFAULT_SHOP, dayOf(30), dayOf(20)]);
    const sup = await supplier(s);
    // Not stock: a bill to stock without a delivery recorded at the till is meant to show in the stock check.
    const billAccount = (await ap(s, { op: 'info' })).accounts.find((a: any) => !['inventory', 'ingredients'].includes(a.systemKey)).id as string;
    const cust = (await ar({ op: 'customer_save', request_id: randomUUID(), name: 'Syarikat Maju', terms_days: 30 })).id as string;

    const bills: Array<{ id: string; sen: number }> = [];
    const payments: string[] = [];
    const invoices: Array<{ id: string; sen: number }> = [];
    const receipts: Array<{ id: string; sen: number }> = [];
    const expenses: string[] = [];
    const moves: string[] = [];
    const sold: Array<{ id: string; method: string; qty: number; net: number; sst: number; total: number; refunded: boolean }> = [];
    const done: Record<string, number> = {};
    const refused: Record<string, number> = {};
    let n = 0;
    const openCash = async () => (await unexplained()).filter((i) => i.kind === 'cash' && i.openSen > 0)
      .map((i) => ({ id: i.id, sen: i.openSen, kind: i.sen < 0 ? 'cash_out' : 'cash_in' }));
    const bank = () => r.one(banks);
    const part = (sen: number) => (r.chance(0.5) ? sen : r.int(1, sen));

    const ops: Record<string, () => Promise<unknown>> = {
      async shortShift() {
        const x = { id: `short${++n}`, days: r.int(1, 55), counted: 20000 - r.int(1, 100) * 100, version: 1 };
        await closeShort(x);
        shorts.push(x);
      },
      async recount() {
        const x = r.one(shorts);
        if (!x) return false;
        x.counted = 20000 - r.int(0, 100) * 100;
        x.version += 1;
        await closeShort(x);
      },
      /** A delivery and the supplier's bill for it, dated on either side of the books' start. */
      async deliveryBill() {
        const po = await push(s.db, s.owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ variant_id: 'vap', qty: 20, unit_cost_sen: 500 }] }) as any;
        await push(s.db, s.owner, 'bo_po_transition', { id: po.id, action: 'send', base_version: po.version });
        const line = (await q<{ id: string }>(s, 'select id from purchase_order_lines where po_id = $1', [po.id]))[0]!.id;
        const rc = await push(s.db, s.owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: line, qty: 20 }] }) as any;
        const day = r.int(1, 60);
        // Test clock: the delivery happened some days ago.
        await s.db.exec(`set session_replication_role = replica`);
        await s.db.query(`update purchase_receipts set received_at = $1 where id = $2`, [ago(day), rc.receiptId]);
        await s.db.query(`update stock_movements set created_at = $1 where variant_id = 'vap' and created_at > now() - interval '1 hour'`, [ago(day)]);
        await s.db.exec(`set session_replication_role = origin`);
        const d = await apw(s, { op: 'save', request_id: randomUUID(), supplier_id: sup, number: `D-${++n}`, date: dayOf(r.int(1, 60)), total_sen: 10000,
          po_id: po.id, receipt_ids: [rc.receiptId], items: [{ po_line_id: line, qty: 20, unit_cost_sen: 500 }] });
        await apw(s, { op: 'approve', id: d.id, confirm_own: true, confirm_duplicate: true });
        bills.push({ id: d.id, sen: 10000 });
      },
      async moveStart() {
        const days = startDays + r.int(1, 15);
        if (days > 85) return false;
        await enable(s, days);
        startDays = days;
      },
      async sale() {
        const id = `s${++n}`;
        const method = r.one(['cash', 'cash', 'card', 'duitnow', 'tng']);
        const qty = r.int(1, 4);
        const price = r.int(100, 3000);
        const net = qty * price;
        const bp = r.one([0, 600, 800]);
        const sst = Math.floor((net * bp + 5000) / 10000);
        const tbr = net + sst;
        const total = method === 'cash' ? round5(tbr) : tbr;
        await push(s.db, s.t1, 'sync_push_sale', {
          action_id: randomUUID(),
          sale: {
            id, device_id: 'T1', request_id: `req-${id}`, receipt_no: `T1-${String(n).padStart(6, '0')}`, shift_id: 'sh1',
            staff_id: 'stf1', created_at: ago(r.int(0, 80)), source: 'counter', preorder_id: null, payment_method: method,
            tendered_sen: method === 'cash' ? total : null, change_sen: method === 'cash' ? 0 : null, subtotal_sen: net,
            promotion_discount_sen: 0, voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: sst, service_charge_sen: 0,
            service_charge_sst_sen: 0, order_type: 'takeaway', total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr,
            total_sen: total, voucher_code: null, voucher_status: 'none', applied_promotion_ids: [], cart_promotion_id: null,
            manual_discount_reasons: [], status: 'completed',
          },
          lines: [{ id: `${id}-l`, device_id: 'T1', sale_id: id, line_index: 0, item_name: 'Loaf', variant_name: 'Whole', manual_discount_reason: null,
            line_id: 'ln0', variant_id: 'v1', qty, unit_price_sen: price, unit_cost_sen: 200, gross_sen: net, promotion_id: null,
            promotion_discount_sen: 0, manual_discount_sen: 0, cart_discount_sen: 0, net_sen: net, sst_rate_bp: bp, sst_sen: sst }],
          movements: [movement(`${id}-m`, { ref_id: id, qty: -qty })],
        });
        sold.push({ id, method, qty, net, sst, total, refunded: false });
      },
      async refund() {
        const sale = r.one(sold.filter((x) => !x.refunded));
        if (!sale) return false;
        const id = `r${++n}`;
        const a = refundLineAmount({ qty: sale.qty, netSen: sale.net, sstSen: sale.sst, unitCostSen: 200 }, 0, sale.qty);
        const tbr = a.netSen + a.sstSen;
        const total = sale.method === 'cash' ? round5(tbr) : tbr;
        const restock = r.chance(0.7);
        await push(s.db, s.t1, 'sync_push_refund', approve({
          action_id: randomUUID(),
          refund: { id, device_id: 'T1', request_id: `req-${id}`, sale_id: sale.id, shift_id: 'sh1', staff_id: 'stf1', approved_by: 'own1',
            reason: 'stale', method: sale.method, is_void: true, total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr,
            total_sen: total, service_charge_sen: 0, service_charge_sst_sen: 0, created_at: ago(r.int(0, 10)) },
          refund_lines: [{ device_id: 'T1', sale_line_id: `${sale.id}-l`, qty: sale.qty, net_sen: a.netSen, sst_sen: a.sstSen, cost_sen: a.costSen, restock }],
          movements: [movement(`${id}-m`, { type: restock ? 'refund_return' : 'disposal', qty: restock ? sale.qty : 0, ref_id: id, reason: `${sale.id}-l` })],
        }, 'refund', 'own1'));
        sale.refunded = true;
      },
      async tillCash() {
        const kind = r.chance(0.7) ? 'cash_out' : 'cash_in';
        await push(s.db, s.t1, 'sync_push_cash', cashAction(`c${++n}`, { kind, sen: r.int(1, 40) * 100, created_at: ago(r.int(0, 30)) }));
      },
      async bill() {
        const sen = r.int(10, 200) * 100;
        const d = await draft(s, sup, { number: `B-${++n}`, date: dayOf(r.int(5, 60)), total_sen: sen,
          lines: [{ account_id: billAccount, amount_sen: sen }] });
        await apw(s, { op: 'approve', id: d.id, confirm_own: true, confirm_duplicate: true });
        bills.push({ id: d.id, sen });
      },
      async paySupplier() {
        const b = r.one(bills);
        if (!b) return false;
        const sen = part(b.sen);
        const cash = r.chance(0.3) ? r.one((await openCash()).filter((c) => c.kind === 'cash_out')) : undefined;
        const short = !cash && r.chance(0.15) ? r.one(await shortages()) : undefined;
        const drawn = cash?.sen ?? short?.sen;
        const res = await apw(s, { op: 'pay', request_id: randomUUID(), supplier_id: sup, date: dayOf(r.chance(0.7) ? r.int(0, 4) : r.int(5, 60)),
          ...(cash ? { method: 'cash_drawer', ...linkTo('cash', cash.id) } : short ? { method: 'cash_drawer', ...linkTo('count', short.id) }
            : r.chance(0.2) ? { method: 'cash_drawer' } : { method: r.one(['bank', 'cheque']), bank_account_id: bank() }),
          allocations: [{ ap_bill_id: b.id, amount_sen: drawn ? Math.min(sen, drawn) : sen }] });
        payments.push(res.id);
      },
      async undoPayment() {
        const id = r.one(payments);
        if (!id) return false;
        await apw(s, { op: 'undo_payment', id, reason: 'wrong' });
        payments.splice(payments.indexOf(id), 1);
      },
      async cancelBill() {
        const b = r.one(bills);
        if (!b) return false;
        await apw(s, { op: 'cancel', id: b.id, reason: 'wrong' });
        bills.splice(bills.indexOf(b), 1);
      },
      async invoice() {
        const price = r.int(5, 100) * 100;
        const id = (await ar({ op: 'invoice_save', request_id: randomUUID(), customer_id: cust, terms_days: 30,
          lines: [{ description: 'Cakes', qty_milli: 1000, unit_price_sen: price }] })).id as string;
        const issued = await ar({ op: 'invoice_issue', id, version: 2, date: dayOf(r.int(0, 3)) });
        invoices.push({ id, sen: issued.totalSen });
      },
      async receive() {
        const inv = r.chance(0.6) ? r.one(invoices) : undefined;
        const sen = inv ? part(inv.sen) : r.int(1, 50) * 100;
        const method = r.one(['cash', 'bank_transfer', 'cheque', 'ewallet', 'card']);
        const res = await ar({ op: 'receipt', request_id: randomUUID(), customer_id: cust, date: dayOf(r.int(0, 3)), method, amount_sen: sen,
          ...(method === 'bank_transfer' || method === 'cheque' ? { bank_account_id: bank() } : {}),
          allocations: inv ? [{ invoice_id: inv.id, sen }] : [] });
        receipts.push({ id: res.id, sen });
      },
      async applyAdvance() {
        const rec = r.one(receipts);
        const inv = r.one(invoices);
        if (!rec || !inv) return false;
        await ar({ op: 'apply', request_id: randomUUID(), receipt_id: rec.id, invoice_id: inv.id, sen: r.int(1, 5) * 100 });
      },
      async cancelReceipt() {
        const rec = r.one(receipts);
        if (!rec) return false;
        await ar({ op: 'receipt_cancel', receipt_id: rec.id, reason: 'bounced' });
        receipts.splice(receipts.indexOf(rec), 1);
      },
      async creditOrWriteOff() {
        const inv = r.one(invoices);
        if (!inv) return false;
        if (r.chance(0.5)) await ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: inv.id, amount_sen: r.int(1, inv.sen), reason: 'returns' });
        else await ar({ op: 'writeoff', request_id: randomUUID(), invoice_id: inv.id, reason: 'gone' });
      },
      async expense() {
        const cash = r.chance(0.3) ? r.one((await openCash()).filter((c) => c.kind === 'cash_out')) : undefined;
        const short = !cash && r.chance(0.2) ? r.one(await shortages()) : undefined;
        const from = cash || short ? 'drawer' : r.one(['petty', 'bank', 'own', 'drawer']);
        const p = { op: 'expense_add', request_id: randomUUID(), date: dayOf(r.int(0, 60)), category: r.one(['rent', 'supplies', 'wages', 'other']),
          amount_sen: cash ? cash.sen : short ? r.int(1, short.sen / 100) * 100 : r.int(1, 100) * 100, paid_from: from,
          ...(cash ? linkTo('cash', cash.id) : short ? linkTo('count', short.id) : {}),
          ...(from === 'bank' ? { bank_account_id: bank() } : {}), ...(r.chance(0.2) ? { event_id: 'ev1' } : {}) };
        const res = await money(p);
        expenses.push(res.id);
      },
      async cancelExpense() {
        const id = r.one(expenses);
        if (!id) return false;
        await money({ op: 'expense_cancel', id, reason: 'twice' });
        expenses.splice(expenses.indexOf(id), 1);
      },
      async sortCash() {
        const cash = r.one(await openCash());
        if (!cash) return false;
        const out = cash.kind === 'cash_out';
        const other = r.one(['bank', 'petty', 'owner']);
        const res = await money({ op: 'move_add', request_id: randomUUID(), date: dayOf(1), amount_sen: cash.sen, ...linkTo('cash', cash.id),
          from: out ? 'cash' : other, to: out ? other : 'cash', ...(other === 'bank' ? { [out ? 'to_bank_account_id' : 'from_bank_account_id']: bank() } : {}) });
        moves.push(res.id);
      },
      async moveMoney() {
        const short = r.chance(0.15) ? r.one(await shortages()) : undefined;
        if (short) {
          moves.push((await money({ op: 'move_add', request_id: randomUUID(), date: dayOf(1), amount_sen: short.sen, from: 'cash', to: 'petty',
            ...linkTo('count', short.id) })).id);
          return;
        }
        const [from, to] = r.one([['bank', 'petty'], ['bank', 'bank'], ['owner', 'bank'], ['card_clearing', 'bank'],
          ['ewallet_clearing', 'bank'], ['petty', 'cash'], ['bank', 'owner'], ['other_income', 'bank']] as Array<[string, string]>);
        const res = await money({ op: 'move_add', request_id: randomUUID(), date: dayOf(r.int(0, 50)), amount_sen: r.int(2, 100) * 100, from, to,
          fee_sen: from.endsWith('clearing') ? r.int(0, 100) : 0,
          ...(from === 'bank' ? { from_bank_account_id: banks[0] } : {}), ...(to === 'bank' ? { to_bank_account_id: from === 'bank' ? banks[1] : bank() } : {}) });
        moves.push(res.id);
      },
      async cancelMove() {
        const id = r.one(moves);
        if (!id) return false;
        await money({ op: 'move_cancel', id, reason: 'mistake' });
        moves.splice(moves.indexOf(id), 1);
      },
      async lateStock() {
        await push(s.db, s.t1, 'sync_push_stock', stockAction([movement(`w${++n}`, { type: 'disposal', qty: -r.int(1, 3), created_at: ago(r.int(0, 75)) })]));
      },
      /** A statement that shows some of what the books have, matched; later undos must free it. */
      async statement() {
        const b = bank();
        const books = (await look({ op: 'bank_check', bank_account_id: b, date: dayOf(0) })).bookLines as Array<{ sen: number; date: string }>;
        const some = books.filter(() => r.chance(0.5));
        if (some.length === 0) return false;
        await money({ op: 'statement_import', bank_account_id: b, rows: some.map((x) => ({ date: x.date, description: `line ${++n}`, amount_sen: x.sen })) });
        const c = await look({ op: 'bank_check', bank_account_id: b, date: dayOf(0) });
        if (c.suggestions.length) {
          await money({ op: 'match', pairs: c.suggestions.map((x: any) => ({ bank_line_id: x.bankLineId, journal_line_ids: [x.journalLineId] })) });
        }
      },
      async post() {
        expect(await postAll(s)).toBe(0);
      },
      async lockMonth() {
        const month = `${dayOf(r.int(45, 80)).slice(0, 7)}-01`;
        await write(s, { op: 'lock', month, reason: 'month done' });
      },
    };

    const names = Object.keys(ops);
    const weighted = [...names, 'shortShift', 'shortShift', 'deliveryBill', 'deliveryBill', 'moveStart', 'sale', 'sale', 'tillCash', 'bill', 'paySupplier', 'paySupplier', 'invoice', 'receive', 'expense', 'sortCash', 'sortCash'];
    for (let i = 0; i < 240; i += 1) {
      // The month lock only in the second half, so that later records arrive after it.
      let name = r.one(weighted);
      if (name === 'lockMonth' && i < 110) name = 'sale';
      try {
        if ((await ops[name]!()) !== false) done[name] = (done[name] ?? 0) + 1;
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        if (!why.startsWith('rejected:')) throw new Error(`step ${i} ${name}: ${why}`);
        refused[`${name}: ${why}`] = (refused[`${name}: ${why}`] ?? 0) + 1;
      }
    }
    if (process.env.BOOKS_RANDOM_LOG) console.log(seed, done, refused);
    // Every kind of thing happened at least once.
    // (An advance applied needs one with money left over, which not every run has.)
    expect(names.filter((x) => x !== 'lockMonth' && x !== 'applyAdvance' && !done[x]), JSON.stringify(refused)).toEqual([]);

    await push(s.db, s.t1, 'sync_push_shift', shiftAction({
      id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 10000, closed_at: ago(0), closed_by: 'stf1',
      counted_cash_sen: 50000, expected_cash_sen: 50350, edited_by: null,
    }, 1));
    expect(await postAll(s)).toBe(0);
    // Every month open again, then the start moved before everything, so that nothing is left to the opening balances.
    for (const m of await q<{ month: string }>(s, `select month::text as month from (select distinct on (month) month, locked
        from books_period_events order by month, seq desc) x where locked`)) {
      await write(s, { op: 'unlock', month: m.month, reason: 'to finish' });
    }
    await enable(s, 90);
    expect(await postAll(s)).toBe(0);
    expect(await q(s, 'select * from books_errors')).toEqual([]);
    expect(await unbalanced(s)).toEqual([]);

    // Each bank's statement is completed and confirmed, so that "Check the books" has a line for each.
    for (const b of banks) {
      const open = await look({ op: 'bank_check', bank_account_id: b, date: dayOf(0) });
      if (open.bookLines.length) {
        await money({ op: 'statement_import', bank_account_id: b, rows: open.bookLines.map((x: any) => ({ date: x.date, description: `end ${++n}`, amount_sen: x.sen })) });
      }
      let c = await look({ op: 'bank_check', bank_account_id: b, date: dayOf(0) });
      // Pair what is left by day and amount; the suggestions need not find every one.
      const left = [...c.bookLines];
      for (const line of c.bankLines) {
        const i = left.findIndex((x: any) => x.sen === line.sen && x.date === line.date);
        if (i >= 0) await money({ op: 'match', pairs: [{ bank_line_id: line.id, journal_line_ids: [left.splice(i, 1)[0].id] }] });
      }
      c = await look({ op: 'bank_check', bank_account_id: b, date: dayOf(0) });
      expect(c.bookLines, 'book lines left unmatched').toEqual([]);
      // Lines the books no longer have (an entry taken back after it was on the statement) stay on the bank side.
      await money({ op: 'statement_balance', request_id: randomUUID(), bank_account_id: b, date: dayOf(0), balance_sen: c.booksSen });
    }

    const check = await read(s, { op: 'check', from: dayOf(90), to: dayOf(0) });
    expect(check.waiting).toBe(0);
    expect(check.rows.filter((x: any) => x.diffSen !== 0)).toEqual([]);
    expect(check.rows.map((x: any) => x.key)).toEqual(expect.arrayContaining(['sales', 'payables', 'receivables', 'stock', 'bank_bank', 'bank_bank_b']));

    // Payables are the unpaid bills.
    expect(-(await balance(s, 'payables')) || 0).toBe((await ap(s, { op: 'due' })).aging.totalSen - (await ap(s, { op: 'due' })).unusedCreditSen);
    expect((await arLook({ op: 'overview' })).customers.length).toBeGreaterThan(0);
    const trial = await read(s, { op: 'trial', from: dayOf(90), to: dayOf(0) });
    expect(trial.rows.reduce((a: number, x: any) => a + x.closingSen, 0)).toBe(0);

    // The same balances as when everything is entered in order: empty the journal and book every record once, as it is now.
    // Last, because it leaves the statement matches pointing at nothing.
    const balances = () => q(s, `select a.code, sum(l.debit_sen - l.credit_sen)::bigint::text as sen from journal_lines l
      join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id group by a.code having sum(l.debit_sen - l.credit_sen) <> 0 order by a.code`);
    const lived = await balances();
    await s.db.exec(`set session_replication_role = replica; delete from bank_matches; delete from journal_lines; delete from journal_entries;
      delete from books_skipped; set session_replication_role = origin`);
    expect(await postAll(s)).toBe(0);
    expect(await balances()).toEqual(lived);
    // Only the till moved the books' cash: nothing the back office wrote down after the till was first used is in it.
    expect(await q(s, `select distinct e.source_type from journal_entries e join journal_lines l on l.shop_id = e.shop_id and l.entry_id = e.id
      join books_accounts a on a.shop_id = l.shop_id and a.id = l.account_id
      where a.system_key = 'cash' and e.source_type not in ('sale', 'refund', 'cash', 'shift', 'shift_gap', 'opening')`)).toEqual([]);
  }, 600_000);
});
