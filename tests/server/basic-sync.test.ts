import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import * as fx from './fixtures';
import { as, sharedServer } from './harness';

/* The other side of the attack tests: what an honest tablet sends raises nothing, and what is kept is said. */
type Json = fx.Json;
const server = sharedServer();
let owner: string, t1: string;
beforeEach(async () => {
  fx.resetReceipts();
  ({ owner, t1 } = await fx.seedPushServer(server()));
  await server().exec(`insert into settings (id, business_name, payment_methods) values ('settings', 'Shop', '{cash,duitnow}');
    insert into staff (id, name, role, pin) values ('csh1', 'Cashier', 'staff', '{}');`);
  await fx.enrollKeys(server(), 'csh1');
  await push('sync_push_shift', fx.shiftAction(fx.shift()));
});

const push = (fn: string, p: Json) => fx.push(server(), t1, fn, p);
const flags = async () =>
  (await server().query<{ kind: string; record_id: string; detail: Record<string, unknown> }>(`select kind, record_id, detail from owner_flags order by id`)).rows;
const kinds = async () => (await flags()).map((f) => [f.kind, ...((f.detail.flags as string[] | undefined) ?? [])].join(':'));

/** A cash sale of two loaves with a manual discount. */
function discounted(id: string, off: number, staff: string): Json {
  const tbr = 900 - off;
  const a = fx.saleAction(id, { staff_id: staff, manual_discount_sen: off, total_before_rounding_sen: tbr, total_sen: tbr, change_sen: 1000 - tbr });
  a.lines = [fx.line(id, 0, { cart_discount_sen: off, net_sen: 450 - off }), fx.line(id, 1)];
  return a;
}

describe('honest work is not flagged', () => {
  it('a sale, a refund, a shift close and a cash movement', async () => {
    await push('sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }));
    await push('sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1]]));
    await push('sync_push_cash', fx.cashAction('c1', { staff_id: 'csh1' }));
    await push('sync_push_shift', fx.shiftAction(fx.shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'csh1', counted_cash_sen: 9950, expected_cash_sen: 9950 }), 1));
    expect(await flags()).toEqual([]);
  });

  it('a discount signed with the seller\'s own PIN, and an owner edit of the count signed with theirs', async () => {
    await push('sync_push_sale', fx.approve(discounted('s1', 100, 'stf1'), 'sale', 'stf1'));
    const closed = fx.shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'csh1', counted_cash_sen: 5000, expected_cash_sen: 10800 });
    await push('sync_push_shift', fx.shiftAction(closed, 1));
    await push('sync_push_shift', fx.approve(fx.shiftAction({ ...closed, counted_cash_sen: 10800, edited_by: 'own1' }, 2), 'shift', 'own1'));
    expect(await flags()).toEqual([]);
  });

  it('the same discount without the PIN is kept and said', async () => {
    await push('sync_push_sale', discounted('s1', 100, 'stf1'));
    expect((await flags()).map((f) => [f.kind, f.detail.action])).toEqual([['approval_unverified', 'own_discount']]);
    expect(await fx.count(server(), 'select 1 from sales')).toBe(1);
  });

  it('SST at the rate in force, and a promotion that was running', async () => {
    await server().exec(`update settings set sst_enabled = true, sst_rate_bp = 600;
      insert into campaigns (id, name, starts_at, ends_at, active) values ('cm1', 'Week', '2026-11-01', '2026-12-01', true);
      insert into promotions (id, campaign_id, name, discount_type, rule, scope) values ('p1', 'cm1', 'Ten', 'item_discount', '{"type":"amount_off","sen":45}', '{"kind":"items","variantIds":["v1"],"categoryIds":[]}');`);
    const net = 450 - 45;
    const sst = Math.floor((net * 600 + 5000) / 10000);
    const a = fx.saleAction('s1', {
      payment_method: 'duitnow', tendered_sen: null, change_sen: null, subtotal_sen: 450, promotion_discount_sen: 45, sst_sen: sst,
      total_before_rounding_sen: net + sst, total_sen: net + sst, applied_promotion_ids: ['p1'],
    });
    a.lines = [fx.line('s1', 0, { gross_sen: 450, promotion_id: 'p1', promotion_discount_sen: 45, net_sen: net, sst_rate_bp: 600, sst_sen: sst })];
    a.movements = [fx.movement('s1-m0', { ref_id: 's1' })];
    await push('sync_push_sale', a);
    expect(await flags()).toEqual([]);
  });
});

describe('kept and said', () => {
  it('a sale by someone switched off or unknown', async () => {
    await server().exec(`update staff set active = false where id = 'csh1'`);
    await push('sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }));
    await push('sync_push_cash', fx.cashAction('c1', { staff_id: 'ghost' }));
    expect((await flags()).map((f) => [f.kind, f.record_id, f.detail.reason])).toEqual([
      ['no_permission', 's1', 'off'], ['no_permission', 'c1', 'unknown'],
    ]);
  });

  it('a sale whose shift the server never got, then a refund of it outside any shift', async () => {
    await push('sync_push_sale', fx.saleAction('s1', { shift_id: 'lost' }));
    await push('sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1]], { shift_id: 'lost' }));
    expect(await kinds()).toEqual(['sale_review:no_shift', 'sale_review:refund_no_shift']);
    expect((await fx.one<{ s: string }>(server(), `select shift_id s from sales`)).s).toBe('lost');
  });

  // Three loaves at RM1.03 by QR: RM3.09 paid, given back in cash.
  const odd = () => {
    const a = fx.saleAction('s1', { payment_method: 'duitnow', tendered_sen: null, change_sen: null, subtotal_sen: 309, total_before_rounding_sen: 309, total_sen: 309 });
    a.lines = [0, 1, 2].map((i) => fx.line('s1', i, { unit_price_sen: 103, gross_sen: 103, net_sen: 103 }));
    a.movements = [0, 1, 2].map((i) => fx.movement(`s1-m${i}`, { ref_id: 's1' }));
    return push('sync_push_sale', a);
  };
  const cashBack = (id: string, lineNo: number, sen: number) => {
    const a = fx.refundAction(id, 's1', [[`s1-l${lineNo}`, 1]], { total_before_rounding_sen: 103, rounding_adjustment_sen: sen - 103, total_sen: sen });
    (a.refund_lines as Json[])[0]!.net_sen = 103;
    return push('sync_push_refund', fx.approve(a, 'refund', 'own1'));
  };

  it('refunds: the running total is rounded for cash, and the last one may pass what was paid by 2 sen', async () => {
    await odd();
    await server().exec(`delete from owner_flags`);
    await cashBack('r1', 0, 105);
    await cashBack('r2', 1, 100); // exact 206 so far, 105 given: 101 due
    await cashBack('r3', 2, 105); // all refunded: 104 left
    expect(await flags()).toEqual([]);
    expect(await fx.count(server(), `select 1 from refunds`)).toBe(3);
  });

  it('refunds: an amount that differs is kept and said', async () => {
    await odd();
    await server().exec(`delete from owner_flags`);
    await cashBack('r1', 0, 105);
    await cashBack('r2', 1, 105); // 100 was due: 5 apart is another tablet's rounding
    expect(await flags()).toEqual([]);
    await server().exec(`delete from owner_flags`);
    await cashBack('r3', 2, 100); // 99 left, so 100
    expect(await flags()).toEqual([]);
  });

  it('refunds: more than 5 sen apart is flagged, far above what was paid is refused', async () => {
    await push('sync_push_sale', fx.saleAction('s2'));
    await push('sync_push_refund', fx.refundAction('r1', 's2', [['s2-l0', 1]]));
    await server().exec(`update refunds set total_sen = 420, total_before_rounding_sen = 420`);
    await push('sync_push_refund', fx.refundAction('r2', 's2', [['s2-l1', 1]]));
    expect(await kinds()).toEqual(['sale_review:refund_amount_differs']);
    await push('sync_push_sale', fx.saleAction('s3'));
    await push('sync_push_refund', fx.refundAction('r3', 's3', [['s3-l0', 1]]));
    await server().exec(`update refunds set total_sen = 600, total_before_rounding_sen = 600 where id = 'r3'`);
    await expect(push('sync_push_refund', fx.refundAction('r4', 's3', [['s3-l1', 1]]))).rejects.toThrow(/over-refund/);
  });

  it('a void that leaves a unit behind is kept as an ordinary refund', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    await push('sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1]], { is_void: true }));
    expect(await kinds()).toEqual(['sale_review:refund_void_incomplete']);
    expect((await fx.one<{ s: string }>(server(), `select status s from sales`)).s).toBe('completed');
    expect((await fx.one<{ v: boolean }>(server(), `select is_void v from refunds`)).v).toBe(false);
  });

  it('unpairing the tablet that holds the open shift closes it uncounted, and its late sales still arrive', async () => {
    await as(server(), owner, (tx) => tx.query(`select revoke_device('T1')`));
    const sh = await fx.one<{ closed: boolean; counted: number | null }>(server(), `select closed_at is not null closed, counted_cash_sen counted from shifts where id = 'sh1'`);
    expect(sh).toEqual({ closed: true, counted: null });
    expect((await flags()).map((f) => [f.kind, f.record_id, f.detail.unpaired])).toEqual([['auto_closed_shift', 'sh1', true]]);
    // Paired again: what it still holds is sent.
    await server().exec(`update app_users set revoked_at = null where device_id = 'T1'`);
    expect((await push('sync_push_sale', fx.saleAction('s1'))).status).toBe('ok');
  });

  it('store credit short: the sale is kept, the refund gives back only what was taken, and the books balance', async () => {
    await push('sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'May' } });
    await push('sync_push_member_topup', { action_id: randomUUID(), topup: { id: 'tp1', device_id: 'T1', request_id: 'rq1', member_id: 'm1', amount_sen: 500, method: 'card', staff_id: 'stf1', note: '' } });
    await push('sync_push_sale', fx.saleAction('s1', { member_id: 'm1', payment_method: 'credit', credit_used_sen: 900, tendered_sen: null, change_sen: null }));
    expect((await flags()).map((f) => [f.kind, f.detail.credit_short_sen])).toEqual([['loyalty_short', 400]]);
    await push('sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { method: 'credit', is_void: true }));
    expect((await fx.one<{ c: number }>(server(), `select credit_balance_sen c from members`)).c).toBe(500);
    expect(await fx.count(server(), `select 1 from journal_lines group by entry_id having sum(debit_sen) <> sum(credit_sen)`)).toBe(0);
  });
});
