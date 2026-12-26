import { beforeEach, describe, expect, it } from 'vitest';
import type { CartAddon, CartInput } from '../../../src/domain';
import { formatReceipt, formatOrderSlip } from '../../../src/domain';
import { receiptRowsForPrinter } from '../../../src/domain/escpos';
import { seedDemo } from '../../../src/counter/db/seed';
import { listSellable, loadPricingContext } from '../../../src/counter/services/catalog';
import { collectAndPay, createPreorder } from '../../../src/counter/services/preorders';
import { orderSlipInput, receiptInputFromSale } from '../../../src/counter/services/receipt';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { toServer } from '../../../src/counter/sync/mapping';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

const MILK: CartAddon = { addonId: 'milk', name: 'Milk', priceSen: 100 };
const SHOT: CartAddon = { addonId: 'shot', name: 'Extra shot', priceSen: 250 };

const cart = (lines: CartInput['lines'], over: Partial<CartInput> = {}): CartInput => ({
  lines,
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
  ...over,
});
const l = (lineId: string, variantId: string, qty: number, addons?: CartAddon[]) => ({
  lineId,
  variantId,
  qty,
  manualDiscount: null,
  ...(addons ? { addons } : {}),
});

describe('add-ons through the till services', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    aina = seeded.staffIds[0]!;
    await openShift(deps, aina, 10000);
    await deps.db.outbox.clear();
  });

  it('a sale stores the add-ons snapshot on its line and prices them in', async () => {
    const { sale, lines } = await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: cart([l('a', 'croissant', 2, [MILK, SHOT]), l('b', 'croissant', 1)]),
      tenderedSen: null,
    });
    expect(lines.map((x) => [x.unitPriceSen, x.grossSen, x.addons])).toEqual([
      [800, 1600, [MILK, SHOT]],
      [450, 450, []],
    ]);
    expect(sale.summary.totalSen).toBe(2050);
    const stored = await deps.db.saleLines.where('saleId').equals(sale.id).toArray();
    expect(stored.find((x) => x.lineId === 'a')!.addons).toEqual([MILK, SHOT]);
  });

  it('the pushed sale payload carries addons on the line, and the unit price includes them', async () => {
    await completeSale(deps, { requestId: 'r1', staffId: aina, cart: cart([l('a', 'croissant', 1, [MILK])]), tenderedSen: null });
    const row = (await deps.db.outbox.toArray())[0]!;
    const action = row.payload;
    expect(action.kind).toBe('sale');
    if (action.kind !== 'sale') return;
    const { payload } = toServer(action, 'T1');
    const line = (payload.lines as Record<string, unknown>[])[0]!;
    expect(line.addons).toEqual([MILK]);
    expect(line.unit_price_sen).toBe(550);
  });

  it('SST is left off an item with sstApplicable false', async () => {
    await deps.db.settings.update('settings', { sst: { enabled: true, rateBp: 600, sstNo: 'W1' } });
    await deps.db.items.update('giftboxM', { sstApplicable: false });
    const ctx = await loadPricingContext(deps);
    expect(ctx.nonSstItemIds).toEqual(['giftboxM']);
    const { sale, lines } = await completeSale(deps, {
      requestId: 'r2',
      staffId: aina,
      cart: cart([l('a', 'croissant', 1), l('b', 'giftboxM', 1)]),
      tenderedSen: null,
    });
    expect(lines.map((x) => [x.sstRateBp, x.sstSen])).toEqual([[600, 27], [0, 0]]);
    expect(sale.summary.sstSen).toBe(27);
    expect(sale.summary.totalSen).toBe(450 + 4500 + 27);
  });

  it('a full refund of a line returns its add-ons with it (net includes them)', async () => {
    const { sale, lines } = await completeSale(deps, {
      requestId: 'r3',
      staffId: aina,
      cart: cart([l('a', 'croissant', 2, [MILK])]),
      tenderedSen: null,
    });
    expect(sale.summary.totalSen).toBe(1100);
    const refund = await refundSale(deps, {
      requestId: 'rf1',
      staffId: aina,
      ownerPin: '111111',
      saleId: sale.id,
      reason: 'Wrong order',
      lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }],
    });
    expect(refund.totalSen).toBe(550); // one unit: bread plus its milk
    const rest = await refundSale(deps, {
      requestId: 'rf2',
      staffId: aina,
      ownerPin: '111111',
      saleId: sale.id,
      reason: 'Wrong order',
      lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }],
    });
    expect(refund.totalSen + rest.totalSen).toBe(1100);
  });

  it('the receipt and the order slip list the add-ons under the item', async () => {
    const settings = (await deps.db.settings.get('settings'))!;
    const { sale, lines } = await completeSale(deps, {
      requestId: 'r4',
      staffId: aina,
      cart: cart([l('a', 'croissant', 1, [MILK, SHOT])]),
      tenderedSen: null,
    });
    const input = receiptInputFromSale(sale, lines, settings, 'Aina', false);
    const text = formatReceipt(input, 32);
    const i = text.findIndex((t) => t.startsWith('1x Butter Croissant'));
    expect(text[i]).toBe('1x Butter Croissant         8.00');
    expect(text[i + 1]).toBe('  + Milk RM1.00');
    expect(text[i + 2]).toBe('  + Extra shot RM2.50');
    // The printer path keeps them, in printable ASCII.
    const rows = receiptRowsForPrinter({ ...input, lines: [{ ...input.lines[0]!, addons: [{ name: 'Susu çoklat', priceSen: 100 }] }] }, 32).map((r) => r.text);
    expect(rows).toContain('  + Susu coklat RM1.00');

    const order = await createPreorder(deps, {
      requestId: 'po1',
      staffId: aina,
      customerName: 'Siti',
      phone: '012',
      pickupAt: '2026-11-21T10:00:00+08:00',
      notes: '',
      cart: cart([l('a', 'croissant', 1, [MILK])], { paymentMethod: null }),
      payment: 'later',
    });
    expect(formatOrderSlip(orderSlipInput(order, settings, 'Aina'), 32)).toContain('  + Milk');
  });

  it('a pre-order keeps add-ons on its lines and frozen lines, and collecting sells them', async () => {
    await deps.db.settings.update('settings', { sst: { enabled: true, rateBp: 600, sstNo: 'W1' } });
    await deps.db.items.update('giftboxM', { sstApplicable: false });
    const order = await createPreorder(deps, {
      requestId: 'po2',
      staffId: aina,
      customerName: 'Siti',
      phone: '012',
      pickupAt: '2026-11-21T10:00:00+08:00',
      notes: '',
      cart: cart([l('a', 'croissant', 2, [MILK]), l('b', 'giftboxM', 1)], { paymentMethod: null }),
      payment: 'later',
    });
    expect(order.lines[0]!.addons).toEqual([MILK]);
    expect(order.lines[1]!).not.toHaveProperty('addons');
    expect(order.frozenLines![0]).toMatchObject({ unitPriceSen: 550, addons: [MILK] });
    expect(order.frozenLines![0]).not.toHaveProperty('sstExempt');
    expect(order.frozenLines![1]).toMatchObject({ unitPriceSen: 4500, sstExempt: true });
    expect(order.dueSen).toBe(1100 + 66 + 4500);
    const { sale, lines } = await collectAndPay(deps, {
      requestId: 'c1',
      staffId: aina,
      preorderId: order.id,
      cart: cart([], { paymentMethod: 'card' }),
      tenderedSen: null,
    });
    expect(sale.summary.totalSen).toBe(order.dueSen);
    expect(lines[0]!.addons).toEqual([MILK]);
    expect(lines[0]!.unitPriceSen).toBe(550);
    expect(lines[1]!.sstSen).toBe(0);
  });

  it('listSellable gives each item its active add-ons in order, and none for others', async () => {
    await deps.db.itemAddons.bulkAdd([
      { id: 'a2', itemId: 'croissant', name: 'Shot', priceSen: 250, sortOrder: 2, active: true },
      { id: 'a1', itemId: 'croissant', name: 'Milk', priceSen: 100, sortOrder: 1, active: true },
      { id: 'a3', itemId: 'croissant', name: 'Old', priceSen: 100, sortOrder: 3, active: false },
    ]);
    const items = (await listSellable(deps)).flatMap((g) => g.items);
    expect(items.find((i) => i.item.id === 'croissant')!.addons.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(items.find((i) => i.item.id === 'cake')!.addons).toEqual([]);
  });
});
