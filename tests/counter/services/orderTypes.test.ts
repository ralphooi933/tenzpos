import { beforeEach, describe, expect, it } from 'vitest';
import type { CartInput } from '../../../src/domain';
import { formatReceipt } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder } from '../../../src/counter/services/preorders';
import { receiptInputFromSale } from '../../../src/counter/services/receipt';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { toServer } from '../../../src/counter/sync/mapping';
import { testDeps } from '../helpers';

/* Stage 5a on the tablet: order type, service charge, queue number, refunds. */
type T = ReturnType<typeof testDeps>;

describe('order types at the counter', () => {
  let deps: T;
  let aina: string;
  let now: Date;

  beforeEach(async () => {
    now = new Date('2026-12-22T02:00:00Z');
    deps = testDeps();
    deps.now = () => now;
    aina = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, aina, 10000);
  });

  const shopSetsUp = () =>
    deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'], serviceChargeBp: 1000, serviceChargeOrderTypes: ['dine_in'] });

  const cart = (over: Partial<CartInput> = {}): CartInput => ({
    lines: [{ lineId: 'l1', variantId: 'croissant', qty: 3, manualDiscount: null }],
    cartManualDiscount: null,
    voucherCode: null,
    paymentMethod: 'card',
    ...over,
  });
  const sell = (requestId: string, over: Partial<CartInput> = {}) =>
    completeSale(deps, { requestId, staffId: aina, cart: cart(over), tenderedSen: null });

  it('changes nothing for a shop with only takeaway on, even if a cart asks for dine in', async () => {
    const { sale, lines } = await sell('a', { orderType: 'dine_in' });
    expect(sale.orderType).toBe('takeaway');
    expect(sale.queueNo).toBeUndefined();
    expect(sale.summary.serviceChargeSen).toBeUndefined();
    expect(sale.summary.totalSen).toBe(1350);
    const settings = (await deps.db.settings.get('settings'))!;
    const text = formatReceipt(receiptInputFromSale(sale, lines, settings, 'Aina', false), 32).join('\n');
    expect(text).not.toMatch(/Takeaway|Queue|Service charge/);
  });

  it('charges dine in, numbers the queue per business day, prints it and pushes it', async () => {
    await shopSetsUp();
    const first = await sell('a', { orderType: 'dine_in' });
    expect(first.sale).toMatchObject({ orderType: 'dine_in', queueNo: 'T1-001' });
    expect(first.sale.summary).toMatchObject({ serviceChargeSen: 135, totalSen: 1485 });
    const second = await sell('b');
    expect(second.sale).toMatchObject({ orderType: 'takeaway', queueNo: 'T1-002' });
    expect(second.sale.summary.serviceChargeSen).toBeUndefined();
    now = new Date('2026-12-22T17:00:00Z'); // past midnight in Malaysia
    expect((await sell('c')).sale.queueNo).toBe('T1-001');

    const settings = (await deps.db.settings.get('settings'))!;
    const text = formatReceipt(receiptInputFromSale(first.sale, first.lines, settings, 'Aina', false), 32).join('\n');
    expect(text).toContain('Dine in');
    expect(text).toContain('Queue: T1-001');
    expect(text).toMatch(/Service charge\s+1\.35/);

    const { payload } = toServer({ kind: 'sale', sale: first.sale, lines: first.lines, movements: [] }, 'T1');
    expect(payload.sale).toMatchObject({ order_type: 'dine_in', queue_no: 'T1-001', service_charge_sen: 135, service_charge_sst_sen: 0 });
  });

  it('refunds the service charge in parts to the exact sen', async () => {
    await shopSetsUp();
    await deps.db.settings.update('settings', { serviceChargeBp: 751 });
    const { sale, lines } = await sell('a', { orderType: 'dine_in' });
    expect(sale.summary.serviceChargeSen).toBe(101);
    const refunds = [];
    for (const n of [1, 2, 3]) {
      refunds.push(
        await refundSale(deps, {
          requestId: `r${n}`, staffId: aina, ownerPin: '111111', saleId: sale.id, reason: 'x',
          lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }],
        }),
      );
    }
    expect(refunds.reduce((a, r) => a + r.serviceChargeSen!, 0)).toBe(101);
    expect(refunds.reduce((a, r) => a + r.totalSen, 0)).toBe(sale.summary.totalSen);
  });

  it('takes a pre-order as takeaway with no service charge', async () => {
    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'], serviceChargeBp: 1000, serviceChargeOrderTypes: ['takeaway'] });
    const base = { staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-12-23T07:00:00.000Z', notes: '' };
    const later = await createPreorder(deps, { ...base, requestId: 'p1', cart: cart(), payment: 'later' });
    expect(later.dueSen).toBe(1350);
    await createPreorder(deps, { ...base, requestId: 'p2', cart: cart(), payment: { tenderedSen: null } });
    const sale = (await deps.db.sales.where('requestId').equals('p2').first())!;
    expect(sale.summary.totalSen).toBe(1350);
    expect(sale.orderType).toBe('takeaway');
    expect(sale.queueNo).toBeUndefined();
  });
});
