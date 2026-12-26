import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { cancelUnpaidPreorder, createPreorder, pickupDay, setPreorderStatus } from '../../../src/counter/services/preorders';
import { openShift } from '../../../src/counter/services/shift';
import { cartOf, testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

describe('pickupDay', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    aina = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, aina, 10000);
  });

  const order = (
    requestId: string,
    pickupAt: string,
    lines: Array<{ variantId: string; qty: number }>,
    payLater: boolean,
    name = requestId,
  ) =>
    createPreorder(deps, {
      requestId, staffId: aina, customerName: name, phone: '0123', pickupAt, notes: '',
      cart: cartOf(lines, payLater ? null : 'card'),
      payment: payLater ? 'later' : { tenderedSen: null },
    });

  it('sums qty per SKU across paid and unpaid orders and ignores cancelled and collected ones', async () => {
    const day = '2026-11-23';
    await order('a', `${day}T10:00:00+08:00`, [{ variantId: 'cake8', qty: 1 }, { variantId: 'croissant', qty: 4 }], true);
    await order('b', `${day}T09:00:00+08:00`, [{ variantId: 'croissant', qty: 2 }, { variantId: 'cake6', qty: 1 }], false);
    await order('c', `${day}T11:00:00+08:00`, [{ variantId: 'cake6', qty: 2 }], true);
    const cancelled = await order('d', `${day}T12:00:00+08:00`, [{ variantId: 'croissant', qty: 50 }], true);
    await cancelUnpaidPreorder(deps, { preorderId: cancelled.id, staffId: aina, reason: '' });
    const collected = await order('e', `${day}T13:00:00+08:00`, [{ variantId: 'muffin', qty: 9 }], false);
    await setPreorderStatus(deps, { staffId: aina, preorderId: collected.id, to: 'collected', expectedVersion: 1 });
    await order('other-day', '2026-11-24T10:00:00+08:00', [{ variantId: 'croissant', qty: 7 }], true);
    // 23 Nov 23:30 MYT is still the 23rd; 24 Nov 00:15 MYT is not.
    await order('late', `${day}T23:30:00+08:00`, [{ variantId: 'croissant', qty: 1 }], false);
    await order('next', '2026-11-24T00:15:00+08:00', [{ variantId: 'croissant', qty: 100 }], false);

    const r = await pickupDay(deps, day);
    expect(r.orders.map((p) => p.customerName)).toEqual(['b', 'a', 'c', 'late']);
    expect(r.skuTotals).toEqual([
      { variantId: 'croissant', itemName: 'Butter Croissant', variantName: 'Butter Croissant', qty: 7 },
      { variantId: 'cake6', itemName: 'Cake', variantName: 'Cake 6"', qty: 3 },
      { variantId: 'cake8', itemName: 'Cake', variantName: 'Cake 8"', qty: 1 },
    ]);
  });

  it('counts a ready order, and lists nothing for an empty day', async () => {
    const p = await order('a', '2026-11-23T10:00:00+08:00', [{ variantId: 'croissant', qty: 3 }], true);
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
    expect((await pickupDay(deps, '2026-11-23')).skuTotals).toEqual([
      { variantId: 'croissant', itemName: 'Butter Croissant', variantName: 'Butter Croissant', qty: 3 },
    ]);
    expect(await pickupDay(deps, '2026-11-25')).toEqual({ orders: [], skuTotals: [] });
  });

  it('rejects a malformed date', async () => {
    await expect(pickupDay(deps, 'tomorrow')).rejects.toThrow();
  });
});
