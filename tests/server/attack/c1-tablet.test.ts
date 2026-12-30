import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import * as fx from '../fixtures';
import { addShop, addUser, as, sharedServer } from '../harness';

/* Attack, server area: what a tampered tablet can still send without an alert. Every test states the correct behaviour. */
type Json = fx.Json;
const server = sharedServer({ supabaseDefaults: true });
let owner: string, t1: string, t2: string;
beforeEach(async () => {
  fx.resetReceipts();
  ({ owner, t1, t2 } = await fx.seedPushServer(server()));
  await server().exec(`insert into settings (id, business_name, payment_methods) values ('settings', 'Shop', '{cash,duitnow}')`);
  await push('sync_push_shift', fx.shiftAction(fx.shift()));
});

const push = (fn: string, p: Json, user = t1) => fx.push(server(), user, fn, p);
const errorOf = (p: Promise<unknown>): Promise<string> => p.then((r) => `ACCEPTED ${JSON.stringify(r)}`, (e: Error) => e.message);
const flags = async () => (await server().query<{ kind: string; detail: Json }>(`select kind, detail from owner_flags order by id`)).rows
  .map((f) => [f.kind, ...((f.detail.flags as string[] | undefined) ?? [])].join(':'));
const one = <T>(q: string, args: unknown[] = []) => fx.one<T>(server(), q, args);

/** Refused, or kept with an alert. Silently taken is the failure. */
async function refusedOrFlagged(fn: string, p: Json) {
  const before = (await flags()).length;
  const e = await errorOf(push(fn, p));
  const after = await flags();
  expect({ answer: e.slice(0, 80), told: !e.startsWith('ACCEPTED') || after.length > before }).toMatchObject({ told: true });
}
const closed = (over: Json = {}) => fx.shift('sh1', {
  closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, ...over,
});

/** One loaf by QR with `off` taken off as a promotion (on the line when `id`, else on the bill). */
function promoSale(id: string, off: number, promoId: string | null, sale: Json = {}): Json {
  const net = 450 - off;
  const a = fx.saleAction(id, {
    payment_method: 'duitnow', tendered_sen: null, change_sen: null, subtotal_sen: 450, promotion_discount_sen: off,
    total_before_rounding_sen: net, total_sen: net, applied_promotion_ids: promoId ? [promoId] : [], ...sale,
  });
  a.lines = [fx.line(id, 0, promoId
    ? { promotion_id: promoId, promotion_discount_sen: off, net_sen: net }
    : { cart_discount_sen: off, net_sen: net })];
  a.movements = [fx.movement(`${id}-m0`, { ref_id: id })];
  return a;
}
const promo = () => server().exec(`
  insert into campaigns (id, name, starts_at, ends_at, active) values ('cm1', 'Week', '2026-11-01', '2026-12-01', true);
  insert into promotions (id, campaign_id, name, discount_type, rule, scope) values ('p1', 'cm1', 'Ten sen', 'item_discount',
    '{"type":"amount_off","sen":10}', '{"kind":"items","variantIds":["v1"],"categoryIds":[]}');`);
const frozen = [{ line_id: 'l1', variant_id: 'v1', qty: 1, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0 }];
const unpaid = () => push('sync_push_preorder', fx.preorderAction(fx.preorder({ sale_id: null, frozen_lines: frozen, due_sen: 450 })));

describe('the drawer', () => {
  it('a shift closed with an expected amount that leaves out its cash sale', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    await refusedOrFlagged('sync_push_shift', fx.shiftAction(closed({ counted_cash_sen: 10000, expected_cash_sen: 10000 }), 1));
  });
  it('the expected amount of a closed shift is changed afterwards', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    await push('sync_push_shift', fx.shiftAction(closed({ counted_cash_sen: 10000 }), 1));
    const v = (await one<{ v: number }>(`select version v from shifts where id = 'sh1'`)).v;
    await refusedOrFlagged('sync_push_shift', fx.shiftAction(closed({ counted_cash_sen: 10000, expected_cash_sen: 10000 }), v));
  });
  it('a cash sale put in the tablet\'s own shift that was already counted and closed', async () => {
    await push('sync_push_shift', fx.shiftAction(closed({ counted_cash_sen: 10000, expected_cash_sen: 10000 }), 1));
    await push('sync_push_shift', fx.shiftAction(fx.shift('sh2', { opened_at: '2026-11-22T01:00:00.000Z' })));
    await refusedOrFlagged('sync_push_sale', fx.saleAction('s1', { created_at: '2026-11-22T03:00:00.000Z' }));
  });
  it('a sale dated two years before its shift was opened', async () => {
    await refusedOrFlagged('sync_push_sale', fx.saleAction('s1', { created_at: '2024-11-21T03:00:00.000Z' }));
  });
});

describe('discounts', () => {
  it('an unpaid pre-order keyed in at 1 sen while some bill promotion runs', async () => {
    await promo();
    await server().exec(`insert into promotions (id, campaign_id, name, discount_type, rule, scope) values ('p2', 'cm1', 'RM1 off RM100', 'bill_discount',
      '{"type":"amount_off","sen":100}', '{"kind":"cart","minSpendSen":10000}')`);
    await refusedOrFlagged('sync_push_preorder', fx.preorderAction(fx.preorder({ sale_id: null, due_sen: 1, frozen_lines: [{ ...frozen[0], promotion_discount_sen: 449 }] })));
  });
  it('100% off in the name of a running promotion worth 10 sen', async () => {
    await promo();
    await refusedOrFlagged('sync_push_sale', promoSale('s1', 450, 'p1'));
  });
  it('a bill promotion that does not exist, on the sale that collects a real pre-order', async () => {
    await unpaid();
    expect(await flags()).toEqual([]);
    const a = promoSale('s1', 440, null, { source: 'preorder', preorder_id: 'po1' });
    a.movements = [fx.movement('s1-m0', { type: 'preorder_collect', ref_id: 'po1' })];
    await refusedOrFlagged('sync_push_sale', a);
  });
  it('the same discount on an ordinary sale is flagged', async () => {
    await refusedOrFlagged('sync_push_sale', promoSale('s1', 440, null));
  });
});

describe('stock', () => {
  it('a paid pre-order for 2 loaves is changed to 50 loaves', async () => {
    const a = fx.saleAction('ps1', { source: 'preorder', preorder_id: 'po1' });
    a.movements = [];
    await push('sync_push_sale', a);
    await push('sync_push_preorder', fx.preorderAction(fx.preorder()));
    await refusedOrFlagged('sync_push_preorder', fx.preorderAction(fx.preorder({ status: 'ready', version: 2, lines: [{ variant_id: 'v1', qty: 50, item_name: 'Loaf', variant_name: 'Whole' }] })));
  });
  it('a sale that calls itself a pre-order and never moves stock', async () => {
    const a = fx.saleAction('s1', { source: 'preorder', preorder_id: 'ghost' });
    a.movements = [];
    await push('sync_push_sale', a);
    expect(await flags()).not.toEqual([]);
  });
  it('a paid pre-order handed over with no stock leaving', async () => {
    const a = fx.saleAction('ps1', { source: 'preorder', preorder_id: 'po1' });
    a.movements = [];
    await push('sync_push_sale', a);
    await push('sync_push_preorder', fx.preorderAction(fx.preorder()));
    await refusedOrFlagged('sync_push_preorder', fx.preorderAction(fx.preorder({ status: 'collected', version: 2 })));
  });
  it('one delivery from a tablet with its clock years ahead does not stop later cost changes', async () => {
    const delivery = (id: string, cost: number, at: string) =>
      push('sync_push_stock', fx.stockAction([fx.movement(id, { type: 'supplier_in', qty: 5, unit_cost_sen: cost, supplier_name: 'S', created_at: at })]));
    await delivery('d1', 210, '2036-11-21T03:00:00.000Z');
    await delivery('d2', 300, new Date().toISOString());
    expect((await one<{ c: number }>(`select cost_sen c from variants where id = 'v1'`)).c).toBe(300);
  });
});

describe('members', () => {
  const add = (id: string, phone: string, over: Json = {}) =>
    push('sync_push_member', { action_id: randomUUID(), member: { id, device_id: 'T1', phone, name: 'Zulaikha Unik', ...over } });
  it('the 60 lookups an hour cannot be stepped around with sign-ups that are made to fail', async () => {
    await add('m1', '+60123456789');
    let told = '';
    for (let i = 0; i < 70; i++) await errorOf(add(`x${i}`, `+6019000${String(i).padStart(4, '0')}`, { joined_on: 'x' }));
    told = await errorOf(add('y', '+60123456789', { joined_on: 'x' }));
    // Nothing was written for the 70 misses, so the owner sees nothing; the hit is told apart from a miss and gives the member id.
    expect({ told, flags: await flags() }).not.toEqual({ told: expect.stringContaining('m1'), flags: [] });
  });
  it('a cash top-up whose cash record sits in a shift already counted', async () => {
    await add('m1', '+60123456789');
    await push('sync_push_shift', fx.shiftAction(closed({ counted_cash_sen: 10000, expected_cash_sen: 10000 }), 1));
    const errs = [await errorOf(push('sync_push_cash', fx.cashAction('c1', { kind: 'cash_in', sen: 5000, reason: 'Store credit top-up', request_id: 'tp1:cash', created_at: '2026-11-22T03:00:00.000Z' }))),
      await errorOf(push('sync_push_member_topup', { action_id: randomUUID(), topup: { id: 'tp1', device_id: 'T1', request_id: 'tp1', member_id: 'm1', amount_sen: 5000, method: 'cash', note: '', staff_id: 'stf1' } }))];
    expect({ ok: errs.some((e) => !e.startsWith('ACCEPTED')) || (await flags()).length > 0 }).toEqual({ ok: true });
  });
  it('erasing a member also takes the name out of the pre-order alerts', async () => {
    await add('m1', '+60123456789');
    await push('sync_push_preorder', fx.preorderAction(fx.preorder({ customer_name: 'Zulaikha Unik', phone: '0123456789', sale_id: null, due_sen: 100, frozen_lines: [{ ...frozen[0], unit_price_sen: 100 }] })));
    expect(await flags()).toEqual(['preorder_price:price_differs']);
    await as(server(), owner, (tx) => tx.query(`select bo_erase_member('m1')`));
    expect((await one<{ n: string }>(`select customer_name n from preorders where id = 'po1'`)).n).toBe('Deleted member');
    expect(await fx.count(server(), `select 1 from owner_flags where detail::text like '%Zulaikha%'`)).toBe(0);
  });
});

describe('approvals, revoked tablets and odd values', () => {
  it('an approval is good for one action, sale, amount, kind and tablet', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    await push('sync_push_sale', fx.saleAction('s2'));
    const good = fx.refundAction('r1', 's1', [['s1-l0', 1]]);
    for (const over of [{ sale_id: 's2' }, { is_void: true }, { total_sen: 455, rounding_adjustment_sen: 5 }]) {
      const p = { ...good, refund: { ...(good.refund as Json), ...over } } as Json;
      if ('sale_id' in over) p.refund_lines = [{ ...(good.refund_lines as Json[])[0], sale_line_id: 's2-l0' }];
      await refusedOrFlagged('sync_push_refund', p);
      await server().exec(`delete from owner_flags; delete from refund_lines; delete from refunds; delete from sync_actions where kind = 'refund'; delete from stock_movements where type = 'refund_return'; update sales set status = 'completed'`);
    }
    await push('sync_push_refund', good);
    expect(await flags()).toEqual([]);
    const again = { ...good, action_id: randomUUID(), refund: { ...(good.refund as Json), id: 'r2', request_id: 'q2' }, refund_lines: [{ ...(good.refund_lines as Json[])[0], sale_line_id: 's1-l1' }], movements: [fx.movement('r2-m', { type: 'refund_return', qty: 1, ref_id: 'r2' })] };
    await refusedOrFlagged('sync_push_refund', again);
  });
  it('a revoked tablet can send nothing, and its shift is closed with an alert', async () => {
    await as(server(), owner, (tx) => tx.query(`select revoke_device('T1')`));
    expect(await flags()).toEqual(['auto_closed_shift']);
    expect(await errorOf(push('sync_push_sale', fx.saleAction('s1')))).toMatch(/device revoked/);
    expect(await errorOf(push('sync_push_shift', fx.shiftAction(fx.shift('sh2', { device_id: 'T2' })), t2))).toContain('ACCEPTED');
  });
  it('a sale naming another shop\'s shift is refused', async () => {
    const other = await addShop(server());
    const o1 = await addUser(server(), 'device', 'T1', other);
    await server().query(`insert into shifts (id, shop_id, device_id, opened_at, opened_by, opening_float_sen, outlet_id) values ('osh', $1, 'T1', now(), 'x', 0, (select id from outlets where shop_id = $1))`, [other]);
    expect(await errorOf(push('sync_push_sale', fx.saleAction('s1', { shift_id: 'osh' })))).toMatch(/shift missing/);
    expect(o1).toBeTruthy();
  });
  it('huge and odd values are refused, with nothing about the database in the answer', async () => {
    for (const over of [{ receipt_no: 'T1-99999999999999999999999999' }, { shift_id: { a: 1 } }, { created_at: 'x' }, { total_sen: 1e30 }, { points_redeemed: -5 }, { staff_id: ['a'] }] as Json[]) {
      const e = await errorOf(push('sync_push_sale', fx.saleAction(`h${randomUUID()}`, over)));
      if (e.startsWith('ACCEPTED')) expect([over, await flags()]).not.toEqual([over, []]);
      else expect(e).toMatch(/^rejected: /);
    }
  });
});
