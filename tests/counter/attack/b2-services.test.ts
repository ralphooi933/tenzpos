import { beforeEach, describe, expect, it } from 'vitest';
import type { CartInput, PaymentType } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { PosDb } from '../../../src/counter/db/schema';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { unlockStaff, verifyApproverPin } from '../../../src/counter/services/pin';
import { billInput } from '../../../src/counter/services/receipt';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, orderCart } from '../../../src/counter/services/tableOrders';
import { cartOf, testDeps } from '../helpers';

/* Attack: checkout, refunds, table bills, pre-orders, PIN and shift against the services the screens call. */

const OWNER = '111111';
let deps: ReturnType<typeof testDeps>;
let aina: string;

beforeEach(async () => {
  deps = testDeps();
  aina = (await seedDemo(deps)).staffIds[0]!;
  await openShift(deps, aina, 100_000);
});

let req = 0;
const sell = (cart: CartInput, tenderedSen: number | null = null) => completeSale(deps, { requestId: `r${++req}`, staffId: aina, cart, tenderedSen });
const giveBack = (saleId: string, saleLineId: string, qty: number, method?: string) =>
  refundSale(deps, { requestId: `r${++req}`, staffId: aina, ownerPin: OWNER, saleId, reason: 'x', ...(method ? { method } : {}), lines: [{ saleLineId, qty, restock: true }] });

describe('F: refunds never exceed what was paid', () => {
  it('a cash sale refunded one unit at a time', async () => {
    await deps.db.variants.update('muffin', { priceSen: 103 });
    const { sale, lines } = await sell(cartOf([{ variantId: 'muffin', qty: 100 }], 'cash'), 20000);
    expect(sale.summary.totalSen).toBe(10300);
    let back = 0;
    for (let i = 0; i < 100; i++) back += (await giveBack(sale.id, lines[0]!.id, 1)).totalSen;
    expect(back).toBeLessThanOrEqual(10300);
  });

  it('a card sale refunded one unit at a time in cash', async () => {
    await deps.db.variants.update('muffin', { priceSen: 103 });
    const { sale, lines } = await sell(cartOf([{ variantId: 'muffin', qty: 10 }], 'card'));
    let back = 0;
    for (let i = 0; i < 10; i++) back += (await giveBack(sale.id, lines[0]!.id, 1, 'cash')).totalSen;
    expect(back).toBeLessThanOrEqual(sale.summary.totalSen + 2); // one cash rounding is fair
  });
});

describe('F: a table that has eaten can always pay', () => {
  const order = async (qtys: number[]) => {
    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
    await deps.db.floorTables.put({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
    let id: string | null = null;
    for (const qty of qtys) id = (await addRound(deps, { tableId: 't1', orderId: id, cart: cartOf([{ variantId: 'croissant', qty }], null), staffId: aina })).id;
    return (await deps.db.openOrders.get(id!))!;
  };
  const payAll = async (o: Awaited<ReturnType<typeof order>>, picks = allPicks(o)) =>
    sell2(o.id, picks, { ...orderCart(o, picks), paymentMethod: 'card' });
  const sell2 = (id: string, picks: ReturnType<typeof allPicks>, cart: CartInput) =>
    completeSale(deps, { requestId: `r${++req}`, staffId: aina, cart, tenderedSen: null, tableOrder: { id, picks } });

  it('two rounds, each inside the item maximum', async () => {
    // Ordering is refused past the maximum now (counterFixes.test.ts), so the limit comes after the food was served.
    const o = await order([4, 4]);
    await deps.db.items.update('croissant', { maxQty: 5 });
    expect((await payAll(o)).sale.summary.totalSen).toBe(8 * 450);
  });

  it('split by item below the item minimum', async () => {
    await deps.db.items.update('croissant', { minQty: 2 });
    const o = await order([2]);
    expect((await payAll(o, [{ lineId: o.lines[0]!.id, qty: 1 }])).sale.summary.totalSen).toBe(450);
  });

  it('the item was archived after it was served', async () => {
    const o = await order([2]);
    await deps.db.variants.update('croissant', { active: false });
    expect((await payAll(o)).sale.summary.totalSen).toBe(900);
  });

  it('the printed bill still shows the archived item at its price', async () => {
    let o = await order([2]);
    o = await addRound(deps, { tableId: 't1', orderId: o.id, cart: cartOf([{ variantId: 'muffin', qty: 1 }], null), staffId: aina });
    await deps.db.variants.update('croissant', { active: false });
    const bill = await billInput(deps, o, '5');
    expect(bill.lines.map((l) => [l.name, l.grossSen])).toEqual([['Butter Croissant', 900], ['Chocolate Muffin', 550]]);
    expect(bill.totalSen).toBe(1450);
  });
});

describe('F: an unpaid pre-order can be collected at its frozen price', () => {
  const take = () =>
    createPreorder(deps, {
      requestId: `r${++req}`, staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-11-25T02:00:00.000Z', notes: '',
      cart: cartOf([{ variantId: 'cake6', qty: 1 }], null), payment: 'later',
    });
  const collect = async (id: string) => {
    const p = (await deps.db.preorders.get(id))!;
    return collectAndPay(deps, { requestId: `r${++req}`, staffId: aina, preorderId: id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null });
  };
  it('after a price change', async () => {
    const p = await take();
    await deps.db.variants.update('cake6', { priceSen: 9900 });
    expect((await collect(p.id)).sale.summary.totalSen).toBe(6800);
  });
  it('after the cake size was archived', async () => {
    const p = await take();
    await deps.db.variants.update('cake6', { active: false });
    expect((await collect(p.id)).sale.summary.totalSen).toBe(6800);
  });
});

describe('PIN lock', () => {
  it('F: a cashier cannot guess a manager PIN without end by signing in between', async () => {
    let refused = false;
    for (let n = 0; n < 10 && !refused; n++) {
      for (let i = 0; i < 4; i++) {
        await verifyApproverPin(deps, String(900000 + n * 4 + i), 'refund').catch((e) => { if (e.reason === 'locked') refused = true; });
      }
      await unlockStaff(deps, '222222').catch(() => { refused = true; });
    }
    expect(refused).toBe(true); // 40 wrong manager PINs
  });

  it('changing the clock or restarting neither ends nor stretches the lock', async () => {
    let up = 0;
    let date = Date.parse('2026-11-20T01:00:00Z');
    const d = { ...deps, now: () => new Date(date), elapsed: () => up };
    for (let i = 0; i < 5; i++) await unlockStaff(d, '999999').catch(() => {});
    date += 86_400_000; // a day forward
    await expect(unlockStaff(d, '222222')).rejects.toMatchObject({ reason: 'locked' });
    date -= 10 * 86_400_000; // back past the start
    up += 60_000;
    await expect(unlockStaff(d, '222222')).rejects.toMatchObject({ reason: 'locked' });
    // A restart: a new database object, and an elapsed clock that starts again.
    const again = { ...d, db: new PosDb(deps.db.name, { indexedDB, IDBKeyRange }), elapsed: () => up - 60_000 };
    await expect(unlockStaff(again, '222222')).rejects.toMatchObject({ reason: 'locked' });
    up += 4 * 60_000 + 1000;
    await expect(unlockStaff(again, '222222')).resolves.toMatchObject({ name: 'Aina' });
  });
});

describe('F: a queue number is given once a day', () => {
  it('the clock jumps to tomorrow and is put right', async () => {
    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
    const nos: Array<string | undefined> = [];
    const one = async () => nos.push((await sell(cartOf([{ variantId: 'muffin', qty: 1 }], 'card'))).sale.queueNo);
    await one(); await one();
    deps.advance(86_400_000);
    await one();
    deps.advance(-86_400_000);
    await one();
    const today = [nos[0], nos[1], nos[3]];
    expect(new Set(today).size).toBe(3);
  });
});

describe('a random day', () => {
  it('double taps make one sale, and expected cash equals the cash that moved', async () => {
    const custom: PaymentType = { id: 'usd', name: 'Foreign cash', kind: 'cash', active: true, needsReference: false, opensDrawer: true, sortOrder: 9 } as PaymentType;
    const { listPaymentTypes } = await import('../../../src/counter/services/paymentTypes');
    await deps.db.paymentTypes.bulkPut([...(await listPaymentTypes(deps)), custom]);
    await deps.db.settings.update('settings', { sst: { enabled: true, rateBp: 800, sstNo: '' } });
    let s = 7;
    const rnd = (n: number) => ((s = (s * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    let drawer = 100_000;
    const cashy = (m: string) => m === 'cash' || m === 'usd';
    for (let i = 0; i < 40; i++) {
      deps.advance(60_000);
      const method = ['cash', 'card', 'usd', 'duitnow'][rnd(4)]!;
      const args = {
        requestId: `day${i}`, staffId: aina, tenderedSen: cashy(method) ? 100_000 : null,
        cart: cartOf([{ variantId: ['croissant', 'muffin', 'cake6'][rnd(3)]!, qty: 1 + rnd(4) }, { variantId: 'giftboxM', qty: 1 + rnd(2) }], method),
      };
      const [a, b] = await Promise.all([completeSale(deps, args), completeSale(deps, args)]);
      expect(a.sale.id).toBe(b.sale.id);
      if (cashy(method)) drawer += a.sale.tenderedSen! - a.sale.changeSen!;
      const what = rnd(5);
      if (what === 0) {
        const v = await voidSale(deps, { requestId: `v${i}`, staffId: aina, ownerPin: OWNER, saleId: a.sale.id });
        expect(v.totalSen).toBe(a.sale.summary.totalSen);
        if (cashy(method)) drawer -= v.totalSen;
      } else if (what === 1) {
        const f = await giveBack(a.sale.id, a.lines[0]!.id, 1);
        if (cashy(f.method)) drawer -= f.totalSen;
      } else if (what === 2) {
        await addCashMovement(deps, aina, 'cash_out', 300, 'ice', `c${i}`);
        await addCashMovement(deps, aina, 'cash_out', 300, 'ice', `c${i}`);
        drawer -= 300;
      }
    }
    expect(await deps.db.sales.count()).toBe(40);
    const closed = await closeShift(deps, aina, drawer);
    expect(closed.differenceSen).toBe(0);
  });
});
