import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import * as fx from '../fixtures';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';

/* Attack on the basic POS, server area: what a tampered tablet can push. Every test states the correct behaviour. */
type Json = fx.Json;
const server = sharedServer();
let owner: string, t1: string, t2: string;
beforeEach(async () => {
  fx.resetReceipts();
  ({ owner, t1, t2 } = await fx.seedPushServer(server()));
  await server().exec(`insert into settings (id, business_name, payment_methods) values ('settings', 'Shop', '{cash,duitnow}');
    insert into staff (id, name, role, pin) values ('csh1', 'Cashier', 'staff', '{}');`);
  await push('sync_push_shift', fx.shiftAction(fx.shift()));
});

const push = (fn: string, p: Json, user = t1) => fx.push(server(), user, fn, p);
const errorOf = async (p: Promise<unknown>): Promise<string> => p.then((r) => `ACCEPTED ${JSON.stringify(r)}`, (e: Error) => e.message);
const one = <T>(q: string, args: unknown[] = []) => fx.one<T>(server(), q, args);
const alerts = async (id: string) => fx.count(server(), `select 1 from owner_flags where record_id = $1`, [id]);

/** Refused, or taken and flagged for the owner. Both are correct; silently taken is not. */
async function refusedOrFlagged(id: string, p: Json, fn = 'sync_push_sale') {
  const e = await errorOf(push(fn, p));
  const flagged = (await alerts(id)) > 0;
  expect({ answer: e.slice(0, 90), ok: !e.startsWith('ACCEPTED') || flagged }).toMatchObject({ ok: true });
}
/** One loaf line and its sale at these amounts; totals add up. */
function single(id: string, unit: number, o: { bp?: number; promo?: number; promoId?: string | null; cart?: number } = {}, sale: Json = {}): Json {
  const { bp = 0, promo = 0, promoId = null, cart = 0 } = o;
  const net = unit - promo - cart;
  const sst = Math.floor((net * bp + 5000) / 10000);
  const tbr = net + sst;
  const a = fx.saleAction(id, {
    payment_method: 'duitnow', tendered_sen: null, change_sen: null, subtotal_sen: unit, promotion_discount_sen: promo, sst_sen: sst,
    total_before_rounding_sen: tbr, total_sen: tbr, ...sale,
  });
  a.lines = [fx.line(id, 0, { unit_price_sen: unit, gross_sen: unit, promotion_id: promoId, promotion_discount_sen: promo, cart_discount_sen: cart, net_sen: net, sst_rate_bp: bp, sst_sen: sst })];
  a.movements = [fx.movement(`${id}-m0`, { ref_id: id })];
  return a;
}

describe('changed sales are flagged for the owner', () => {
  it('a normal sale is not flagged and a changed price is', async () => {
    await push('sync_push_sale', single('ok', 450));
    expect(await alerts('ok')).toBe(0);
    await refusedOrFlagged('cheap', single('cheap', 1));
  });
  it('a price of 1 sen on a sale that calls itself a pre-order without naming one', async () => {
    await refusedOrFlagged('s1', single('s1', 1, {}, { source: 'preorder', preorder_id: null }));
  });
  it('a sale sent as already voided, with no void or refund behind it', async () => {
    await refusedOrFlagged('s1', single('s1', 450, {}, { status: 'voided' }));
  });
  it('no SST on a taxable item while the shop charges SST', async () => {
    await server().exec(`update settings set sst_enabled = true, sst_rate_bp = 600`);
    await refusedOrFlagged('s1', single('s1', 450));
  });
  it('SST charged to the customer by a shop that has SST switched off', async () => {
    await refusedOrFlagged('s1', single('s1', 450, { bp: 1000 }));
  });
  it('a 100% promotion discount that names no promotion of the shop', async () => {
    await refusedOrFlagged('s1', single('s1', 450, { promo: 450, promoId: 'no-such-promo' }, { applied_promotion_ids: ['no-such-promo'] }));
  });
  it('a voucher discount without any voucher code', async () => {
    await refusedOrFlagged('s1', single('s1', 450, { cart: 400 }, { voucher_discount_sen: 400 }));
  });
  it('service charge left out by leaving out the order type', async () => {
    await server().exec(`update settings set order_types = '{dine_in,takeaway}', service_charge_bp = 1000, service_charge_order_types = '{dine_in,takeaway}'`);
    await refusedOrFlagged('s1', single('s1', 450));
  });
  it('a cash sale that names no shift, so no drawer count ever includes it', async () => {
    await refusedOrFlagged('s1', fx.saleAction('s1', { shift_id: null }));
  });
  it('a sale dated 73 years ahead lands in no report anybody opens', async () => {
    await refusedOrFlagged('s1', single('s1', 450, {}, { created_at: '2099-01-01T03:00:00.000Z' }));
  });
  it('a sale whose stock movements do not match what was sold', async () => {
    const a = single('s1', 450);
    a.movements = [];
    await refusedOrFlagged('s1', a);
  });
});

describe('refunds, shifts and pre-orders', () => {
  it('an approval for RM0.00 cannot void a whole sale without giving anything back', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    const r = fx.refundAction('r1', 's1', [], { is_void: true });
    const e = await errorOf(push('sync_push_refund', r));
    expect({ e: e.slice(0, 60), status: (await one<{ status: string }>(`select status from sales where id = 's1'`)).status }).toMatchObject({ status: 'completed' });
  });
  it('a cash refund must name a real shift', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    const e = await errorOf(push('sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1]], { shift_id: 'ghost' })));
    expect({ e: e.slice(0, 60), ok: !e.startsWith('ACCEPTED') || (await alerts('r1')) + (await alerts('s1')) > 0 }).toMatchObject({ ok: true });
  });
  it('the counted cash of a closed shift changed in the owner\'s name without the owner\'s proof is refused or flagged', async () => {
    const closed = fx.shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'csh1', counted_cash_sen: 5000, expected_cash_sen: 10000 });
    await push('sync_push_shift', fx.shiftAction(closed));
    const v = (await one<{ version: number }>(`select version from shifts where id = 'sh1'`)).version;
    const e = await errorOf(push('sync_push_shift', fx.shiftAction({ ...closed, counted_cash_sen: 10000, edited_by: 'own1' }, v)));
    expect({ e: e.slice(0, 60), ok: !e.startsWith('ACCEPTED') || (await alerts('sh1')) > 0 }).toMatchObject({ ok: true });
  });
  it('one paid sale cannot pay for two pre-orders', async () => {
    await push('sync_push_sale', fx.saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await push('sync_push_preorder', fx.preorderAction(fx.preorder()));
    const e = await errorOf(push('sync_push_preorder', fx.preorderAction(fx.preorder({ id: 'po2' }))));
    expect({ e: e.slice(0, 60), ok: !e.startsWith('ACCEPTED') || (await alerts('po2')) > 0 }).toMatchObject({ ok: true });
  });
  it('an unpaid pre-order keyed in at 1 sen, then paid at 1 sen, is flagged somewhere', async () => {
    const po = fx.preorder({ sale_id: null, lines: [{ variant_id: 'v1', qty: 1, item_name: 'Loaf', variant_name: 'Whole' }],
      frozen_lines: [{ line_id: 'ln0', variant_id: 'v1', qty: 1, unit_price_sen: 1, promotion_id: null, promotion_discount_sen: 0, item_name: 'Loaf', variant_name: 'Whole' }], due_sen: 1 });
    await push('sync_push_preorder', fx.preorderAction(po));
    const a = single('s1', 1, {}, { source: 'preorder', preorder_id: 'po1' });
    a.movements = [fx.movement('s1-m0', { type: 'preorder_collect', ref_id: 'po1' })];
    const e = await errorOf(push('sync_push_sale', a));
    expect(e).toContain('ACCEPTED');
    expect((await alerts('s1')) + (await alerts('po1'))).toBeGreaterThan(0);
  });
  it('sales and the shift close made offline by a cashier who was switched off before the sync are kept', async () => {
    await server().exec(`update staff set active = false where id = 'csh1'`);
    const sale = await errorOf(push('sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' })));
    const close = await errorOf(push('sync_push_shift', fx.shiftAction(fx.shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'csh1', counted_cash_sen: 10900, expected_cash_sen: 10900 }))));
    expect({ sale: sale.slice(0, 50), close: close.slice(0, 50) }).toEqual({ sale: expect.stringContaining('ACCEPTED'), close: expect.stringContaining('ACCEPTED') });
  });
  it('one receipt number at the top of the range does not stop the tablet from selling for good', async () => {
    const e = await errorOf(push('sync_push_sale', single('s1', 450, {}, { receipt_no: 'T1-2147483647' })));
    const next = await as(server(), t1, async (tx) => (await tx.query<{ r: { receiptMaxSeq: number } }>(`select sync_bootstrap() as r`)).rows[0]!.r.receiptMaxSeq + 1);
    const after = await errorOf(push('sync_push_sale', single('s2', 450, {}, { receipt_no: `T1-${String(next).padStart(6, '0')}` })));
    expect({ e: e.slice(0, 60), after: after.slice(0, 60) }).toMatchObject({ after: expect.stringContaining('ACCEPTED') });
  });
  it('a 100% manual discount in the owner\'s name, without the owner\'s proof, is refused or flagged', async () => {
    const a = single('s1', 450, {}, { staff_id: 'own1', manual_discount_sen: 450, total_before_rounding_sen: 0, total_sen: 0, manual_discount_reasons: ['x'] });
    a.lines = [fx.line('s1', 0, { manual_discount_sen: 450, manual_discount_reason: 'x', net_sen: 0 })];
    await refusedOrFlagged('s1', a);
  });
  it('cash taken out under a staff id the shop does not have is refused or flagged', async () => {
    await refusedOrFlagged('c1', fx.cashAction('c1', { staff_id: 'ghost', sen: 9000 }), 'sync_push_cash');
  });
  it('when a tablet dies with its shift open and is unpaired, the other tablet of the outlet can still sync', async () => {
    await as(server(), owner, (tx) => tx.query(`select revoke_device('T1')`));
    const e = await errorOf(push('sync_push_shift', fx.shiftAction(fx.shift('sh2', { device_id: 'T2', opened_at: '2026-11-22T01:00:00.000Z' })), t2));
    expect(e).toContain('ACCEPTED');
  });
});

describe('replays and other shops', () => {
  it('replays, edits of a replay, another device, another shop and odd JSON', async () => {
    const a = fx.saleAction('s1');
    expect((await push('sync_push_sale', a)).status).toBe('ok');
    expect((await push('sync_push_sale', a)).status).toBe('duplicate');
    expect(await errorOf(push('sync_push_sale', { ...a, sale: { ...(a.sale as Json), total_sen: 1 } }))).toMatch(/id reused/);
    expect(await errorOf(push('sync_push_sale', { ...a, action_id: randomUUID() }))).toMatch(/id reused/);
    expect(await errorOf(push('sync_push_sale', fx.saleAction('s2'), t2))).toMatch(/wrong device/);
    expect(await errorOf(push('sync_push_refund', fx.refundAction('r9', 's1', [['s1-l0', 2]])))).toMatch(/over-refund/);
    expect(await errorOf(push('sync_push_sale', { action_id: randomUUID(), sale: 'x', lines: 5 }))).toMatch(/rejected/);
    expect(await errorOf(push('sync_push_cash', fx.cashAction('c1', { sen: 1e300 })))).toMatch(/rejected/);
    expect(await fx.count(server(), `select 1 from sales`)).toBe(1);
    expect(await fx.count(server(), `select 1 from stock_movements`)).toBe(2);
  });
  it('a tablet of another shop cannot use this shop\'s shift, sale, variant or approver, nor write into this shop', async () => {
    await push('sync_push_sale', fx.saleAction('s1'));
    const other = await addShop(server());
    const x = await addUser(server(), 'device', 'T1', other);
    expect(await errorOf(push('sync_push_sale', fx.saleAction('x1'), x))).toMatch(/shift missing/);
    expect(await errorOf(push('sync_push_cash', fx.cashAction('x2'), x))).toMatch(/shift missing/);
    expect(await errorOf(push('sync_push_refund', fx.refundAction('x3', 's1', [['s1-l0', 1]]), x))).toMatch(/rejected/);
    expect(await errorOf(push('sync_push_stock', fx.stockAction([fx.movement('x4', { type: 'baked_in', qty: 5 })]), x))).toMatch(/unknown variant/);
    await errorOf(push('sync_push_shift', fx.shiftAction(fx.shift('x5', { shop_id: DEFAULT_SHOP, opened_by: 'nobody' })), x));
    expect(await fx.count(server(), `select 1 from shifts where id = 'x5' and shop_id = $1`, [DEFAULT_SHOP])).toBe(0);
    const pulled = JSON.stringify(await as(server(), x, async (tx) => (await tx.query(`select sync_pull(0) as r`)).rows));
    expect(pulled).not.toMatch(/Loaf|LOAF-1|stf1/);
    expect(owner).toBeTruthy();
  });
});
