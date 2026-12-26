// Random trading days, pushed the way a tablet pushes them: every entry balances, and the books agree with the POS reports
// to the sen.
import { beforeEach, describe, expect, it } from 'vitest';
import { refundLineAmount } from '../../src/domain/refunds';
import { approve, cashAction, shiftAction, stockAction, movement, type Json } from './fixtures';
import { ago, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop } from './books-kit';
import { sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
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

interface Line { id: string; qty: number; net: number; sst: number; cost: number }
interface Sold { id: string; method: string; lines: Line[]; charge: number; chargeSst: number; total: number }

describe.each([1, 2])('random trading (seed %i)', (seed) => {
  it('always balances and matches the POS reports', async () => {
    const r = random(seed);
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement(`in-${seed}`, { type: 'supplier_in', qty: 1000, created_at: ago(70) })]));
    await push(s.db, s.t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'Mei' } });
    await push(s.db, s.t1, 'sync_push_member_topup', {
      action_id: randomUUID(),
      topup: { id: randomUUID(), device_id: 'T1', request_id: randomUUID(), member_id: 'm1', amount_sen: 500000, method: 'cash', note: '' },
    });
    await enable(s);

    const sold: Sold[] = [];
    let receipt = 0;
    for (let n = 0; n < 45; n += 1) {
      const id = `s${n}`;
      const method = r.one(['cash', 'cash', 'card', 'duitnow', 'tng', 'credit']);
      const lines: Json[] = [];
      const kept: Line[] = [];
      let gross = 0;
      let net = 0;
      let sst = 0;
      let promo = 0;
      let manual = 0;
      let voucher = 0;
      for (let i = 0; i < r.int(1, 3); i += 1) {
        const qty = r.int(1, 4);
        const price = r.int(100, 2000);
        const g = qty * price;
        const lp = r.chance(0.3) ? r.int(0, Math.floor(g / 4)) : 0;
        const lm = r.chance(0.2) ? r.int(0, Math.floor(g / 4)) : 0;
        const lc = r.chance(0.2) ? r.int(0, Math.floor(g / 4)) : 0;
        const bp = r.one([0, 600, 800]);
        const ln = g - lp - lm - lc;
        const ls = Math.floor((ln * bp + 5000) / 10000);
        const lineId = `${id}-l${i}`;
        lines.push({
          id: lineId, device_id: 'T1', sale_id: id, line_index: i, item_name: 'Loaf', variant_name: 'Whole', manual_discount_reason: null,
          line_id: `ln${i}`, variant_id: 'v1', qty, unit_price_sen: price, unit_cost_sen: 200, gross_sen: g, promotion_id: null,
          promotion_discount_sen: lp, manual_discount_sen: lm, cart_discount_sen: lc, net_sen: ln, sst_rate_bp: bp, sst_sen: ls,
        });
        kept.push({ id: lineId, qty, net: ln, sst: ls, cost: 200 });
        gross += g;
        net += ln;
        sst += ls;
        promo += lp;
        manual += lm;
        voucher += lc;
      }
      const charge = r.chance(0.4) ? Math.floor((net * 1000 + 5000) / 10000) : 0;
      const chargeSst = charge && r.chance(0.5) ? Math.floor((charge * 600 + 5000) / 10000) : 0;
      const tbr = net + sst + charge + chargeSst;
      const total = method === 'cash' ? round5(tbr) : tbr;
      receipt += 1;
      const tendered = method === 'cash' ? total + r.one([0, 100, 500]) : null;
      await push(s.db, s.t1, 'sync_push_sale', {
        action_id: randomUUID(),
        sale: {
          id, device_id: 'T1', request_id: `req-${id}`, receipt_no: `T1-${String(receipt).padStart(6, '0')}`, shift_id: 'sh1',
          staff_id: 'stf1', created_at: ago(r.int(0, 60)), source: 'counter', preorder_id: null, payment_method: method,
          tendered_sen: tendered, change_sen: tendered === null ? null : tendered - total, subtotal_sen: gross,
          promotion_discount_sen: promo, voucher_discount_sen: voucher, manual_discount_sen: manual, sst_sen: sst + chargeSst,
          service_charge_sen: charge, service_charge_sst_sen: chargeSst, order_type: 'takeaway',
          total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr, total_sen: total, voucher_code: null,
          voucher_status: 'none', applied_promotion_ids: [], cart_promotion_id: null, manual_discount_reasons: [], status: 'completed',
          ...(method === 'credit' ? { member_id: 'm1', credit_used_sen: total } : {}),
        },
        lines,
        movements: lines.map((l, i) => movement(`${id}-m${i}`, { ref_id: id, qty: -(l.qty as number) })),
      });
      sold.push({ id, method, lines: kept, charge, chargeSst, total });
    }

    // Refunds and voids of about a third of them.
    let k = 0;
    for (const sale of sold.filter(() => r.chance(0.35))) {
      k += 1;
      const id = `r${k}`;
      const whole = r.chance(0.5);
      const picked = sale.lines.filter((_, i) => whole || i === 0).map((l) => {
        const qty = whole ? l.qty : r.int(1, l.qty);
        const a = refundLineAmount({ qty: l.qty, netSen: l.net, sstSen: l.sst, unitCostSen: l.cost }, 0, qty);
        return { l, qty, ...a, restock: r.chance(0.7) };
      });
      const all = whole;
      const charge = all ? sale.charge : 0;
      const chargeSst = all ? sale.chargeSst : 0;
      const tbr = picked.reduce((a, p) => a + p.netSen + p.sstSen, charge + chargeSst);
      const total = sale.method === 'cash' ? round5(tbr) : tbr;
      const a: Json = {
        action_id: randomUUID(),
        refund: {
          id, device_id: 'T1', request_id: `req-${id}`, sale_id: sale.id, shift_id: 'sh1', staff_id: 'stf1', approved_by: 'own1',
          reason: 'stale', method: sale.method, is_void: all, total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr,
          total_sen: total, service_charge_sen: charge, service_charge_sst_sen: chargeSst, created_at: ago(r.int(0, 20)),
        },
        refund_lines: picked.map((p) => ({
          device_id: 'T1', sale_line_id: p.l.id, qty: p.qty, net_sen: p.netSen, sst_sen: p.sstSen, cost_sen: p.costSen, restock: p.restock,
        })),
        movements: picked.map((p, i) =>
          movement(`${id}-m${i}`, { type: p.restock ? 'refund_return' : 'disposal', qty: p.restock ? p.qty : 0, ref_id: id, reason: p.l.id })),
      };
      await push(s.db, s.t1, 'sync_push_refund', approve(a, 'refund', 'own1'));
    }

    await push(s.db, s.t1, 'sync_push_cash', cashAction('c1', { kind: 'cash_in', sen: 2000, created_at: ago(5) }));
    await push(s.db, s.t1, 'sync_push_cash', cashAction('c2', { kind: 'cash_out', sen: 700, created_at: ago(4) }));
    await push(s.db, s.t1, 'sync_push_stock', stockAction([movement('d1', { type: 'disposal', qty: -3, created_at: ago(3) })]));
    await push(s.db, s.t1, 'sync_push_shift', shiftAction({
      id: 'sh1', device_id: 'T1', opened_at: ago(80), opened_by: 'stf1', opening_float_sen: 10000, closed_at: ago(0), closed_by: 'stf1',
      counted_cash_sen: 50000, expected_cash_sen: 50350, edited_by: null,
    }, 1));

    expect(await postAll(s)).toBe(0);
    expect(await q(s, 'select * from books_errors')).toEqual([]);
    expect(await unbalanced(s)).toEqual([]);

    const check = await read(s, { op: 'check', from: dayOf(90), to: dayOf(0) });
    expect(check.waiting).toBe(0);
    expect(check.rows.filter((x: any) => x.diffSen !== 0)).toEqual([]);
    expect(check.rows.map((x: any) => x.key)).toEqual(expect.arrayContaining(['sales', 'sst', 'service_charge', 'rounding', 'cost',
      'pay_cash', 'pay_card_clearing', 'pay_ewallet_clearing', 'pay_store_credit', 'stock', 'store_credit', 'deposits']));
    expect(check.rows.find((x: any) => x.key === 'sales').posSen).toBeGreaterThan(0);

    // Till cash in (RM20) and out (RM7) and the count (RM3.50 short) wait to be explained. The first float (RM100), in a
    // shop with one outlet and no opening cash typed, is a difference in the opening cash.
    expect(await balance(s, 'drawer_open')).toBe(-2000 + 700 + 350);
    expect(await balance(s, 'opening_difference')).toBe(-10000);
    expect(await balance(s, 'wastage')).toBeGreaterThanOrEqual(600);

    const trial = await read(s, { op: 'trial', from: dayOf(90), to: dayOf(0) });
    expect(trial.rows.reduce((a: number, x: any) => a + x.closingSen, 0)).toBe(0);

    // Posting again finds nothing, and the same source never posts twice.
    const before = (await q(s, 'select count(*)::int as n from journal_entries'))[0].n;
    expect(await write(s, { op: 'refresh' })).toMatchObject({ posted: 0, failed: 0, remaining: 0 });
    expect((await q(s, 'select count(*)::int as n from journal_entries'))[0].n).toBe(before);
    expect(await q(s, `select source_type, source_id from journal_entries where shop_id = $1 group by 1, 2 having count(*) > 1`, [DEFAULT_SHOP])).toEqual([]);
  }, 120_000);
});
