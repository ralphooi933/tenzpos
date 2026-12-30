import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { PosDb } from '../../../src/counter/db/schema';
import { seedDemo } from '../../../src/counter/db/seed';
import { approvalKeyFor, rememberApprovalKey } from '../../../src/counter/services/approvalKeys';
import { checkDiscount, discountApprovalOf } from '../../../src/counter/services/permissions';
import { unlockStaff, verifyApproverPin } from '../../../src/counter/services/pin';
import { billInput } from '../../../src/counter/services/receipt';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, orderCart } from '../../../src/counter/services/tableOrders';
import { cartOf, grantManager, testDeps } from '../helpers';

/* Further cases of the counter money and sign-in rules. */

let deps: ReturnType<typeof testDeps>;
let aina: string;
let ben: string;

beforeEach(async () => {
  deps = testDeps();
  [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
  await deps.db.staff.update(aina, { roleId: undefined }); // a plain cashier
  await grantManager(deps, ben);
});

describe('the discount check at payment', () => {
  const approved = () => {
    rememberApprovalKey(deps, ben, new Uint8Array(32));
    return discountApprovalOf(deps, ben, 30);
  };

  it('takes a stored approval for the approved percentage or less, only', async () => {
    const a = approved();
    expect(await checkDiscount(deps, aina, 30, a)).toEqual({ ok: true, approvedBy: ben });
    expect(await checkDiscount(deps, aina, 31, a)).toEqual({ ok: false });
    expect(await checkDiscount(deps, aina, 10, null)).toEqual({ ok: false });
  });

  it('asks again once the manager’s key is gone', async () => {
    const a = approved();
    expect(a.signed).toBe(true);
    deps.advance(11 * 60_000);
    expect(approvalKeyFor(deps, ben)).toBeNull();
    expect(await checkDiscount(deps, aina, 30, a)).toEqual({ ok: false });
  });

  it('asks again when the approver has been switched off, and never for someone who may give it', async () => {
    const a = approved();
    expect(await checkDiscount(deps, ben, 100, null)).toEqual({ ok: true });
    await deps.db.staff.update(ben, { active: false });
    expect(await checkDiscount(deps, aina, 30, a)).toEqual({ ok: false });
  });
});

describe('table orders', () => {
  const order = async (qtys: number[], orderId: string | null = null) => {
    await deps.db.floorTables.put({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
    let id = orderId;
    for (const qty of qtys) id = (await addRound(deps, { tableId: 't1', orderId: id, cart: cartOf([{ variantId: 'croissant', qty }], null), staffId: aina })).id;
    return (await deps.db.openOrders.get(id!))!;
  };

  it('counts what is already on the order against the maximum', async () => {
    await deps.db.items.update('croissant', { maxQty: 5 });
    const o = await order([4]);
    await expect(order([2], o.id)).rejects.toThrow(/maximum for one order is 5\. This would make 6/);
    expect((await order([1], o.id)).lines).toHaveLength(2);
  });

  it('counts what is already on the order towards the minimum', async () => {
    await deps.db.items.update('croissant', { minQty: 3 });
    await expect(order([2])).rejects.toThrow(/minimum for one order is 3/);
    const o = await order([3]);
    expect((await order([1], o.id)).lines).toHaveLength(2);
  });

  it('pays a weighed item that was archived and is no longer sold by weight', async () => {
    await openShift(deps, aina, 0);
    const o = await order([1]);
    await deps.db.openOrders.put({ ...o, lines: o.lines.map((l) => ({ ...l, weightG: 250, unitPriceSen: 1000 })) });
    await deps.db.variants.update('croissant', { active: false });
    const now = (await deps.db.openOrders.get(o.id))!;
    const picks = allPicks(now);
    const { sale, lines } = await completeSale(deps, {
      requestId: 'w1', staffId: aina, cart: { ...orderCart(now, picks), paymentMethod: 'card' }, tenderedSen: null, tableOrder: { id: o.id, picks },
    });
    expect(sale.summary.totalSen).toBe(1000);
    expect(lines[0]).toMatchObject({ weightG: 250 });
  });

  it('does not print a bill with a line it cannot price', async () => {
    const o = await order([2]);
    await deps.db.variants.delete('croissant');
    await expect(billInput(deps, o, '5')).rejects.toThrow(/bill was not printed: Butter Croissant/);
  });
});

describe('queue numbers', () => {
  it('keeps the last seven days and reads what an earlier version stored', async () => {
    await openShift(deps, aina, 0);
    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
    await deps.db.meta.put({ key: 'queueSeq', value: { date: '2026-11-20', seq: 41 } });
    let n = 0;
    const one = async () =>
      (await completeSale(deps, { requestId: `q${++n}`, staffId: aina, cart: cartOf([{ variantId: 'muffin', qty: 1 }], 'card'), tenderedSen: null })).sale.queueNo;
    expect(await one()).toMatch(/42$/);
    for (let i = 0; i < 9; i++) {
      deps.advance(86_400_000);
      await one();
    }
    expect((await deps.db.meta.get('queueSeq'))!.value).toHaveLength(7);
  });
});

describe('wrong PINs typed to approve', () => {
  it('lock after five even with correct sign-ins between, and the owner is in again after the lock', async () => {
    const wrong = () => verifyApproverPin(deps, '999999', 'refund').catch((e: { reason: string }) => e.reason);
    for (let i = 0; i < 4; i++) {
      expect(await wrong()).toBe('wrong');
      await unlockStaff(deps, '222222');
    }
    expect(await wrong()).toBe('locked');
    await expect(unlockStaff(deps, '111111')).rejects.toMatchObject({ reason: 'locked' });
    deps.advance(5 * 60_000);
    expect((await unlockStaff(deps, '111111')).role).toBe('owner');
    expect(await wrong()).toBe('wrong'); // counted from nothing again
  });

  it('a correct approval clears them', async () => {
    const wrong = () => verifyApproverPin(deps, '999999', 'refund').catch((e: { reason: string }) => e.reason);
    for (let i = 0; i < 4; i++) await wrong();
    await verifyApproverPin(deps, '111111', 'refund');
    expect(await wrong()).toBe('wrong');
  });
});

describe('twenty wrong PINs in an hour', () => {
  let date: number;
  let running: number;
  let d: ReturnType<typeof testDeps>;
  beforeEach(() => {
    date = deps.now().getTime();
    running = 0;
    d = { ...deps, now: () => new Date(date), elapsed: () => running };
  });
  const reason = (pin: string) => unlockStaff(d, pin).then(() => 'ok', (e: { reason: string }) => e.reason);
  /** n wrong tries, signing in correctly after every fourth so the five-in-a-row lock never comes. */
  const guess = async (n: number) => {
    const out: string[] = [];
    for (let i = 1; i <= n; i++) {
      out.push(await reason('999999'));
      if (i % 4 === 0 && i < n) await reason('222222');
    }
    return out;
  };

  it('lock entry until the oldest run out, although correct sign-ins came between', async () => {
    expect((await guess(19)).every((r) => r === 'wrong')).toBe(true);
    await reason('222222');
    expect(await reason('999999')).toBe('locked');
    expect(await reason('111111')).toBe('locked');
    running += 5 * 60_000;
    expect(await reason('111111')).toBe('locked');
    running += 55 * 60_000;
    expect(await reason('111111')).toBe('ok');
    expect(await reason('999999')).toBe('wrong');
  });

  it('forget a try after an hour of running time, not by changing the date or restarting', async () => {
    await guess(19);
    await reason('222222');
    expect(await reason('999999')).toBe('locked');
    for (const moved of [86_400_000, -2 * 86_400_000]) {
      date += moved;
      const restarted = { ...d, db: new PosDb(deps.db.name, { indexedDB, IDBKeyRange }) };
      await expect(unlockStaff(restarted, '111111')).rejects.toMatchObject({ reason: 'locked', waitMs: 60 * 60_000 });
    }
    running += 60 * 60_000;
    expect(await reason('999999')).toBe('wrong');
  });

  it('let only as many tries in as have run out, and say how long', async () => {
    await guess(10);
    await reason('222222');
    running += 30 * 60_000;
    await guess(9);
    await reason('222222');
    await expect(unlockStaff(d, '999999')).rejects.toMatchObject({ reason: 'locked', waitMs: 30 * 60_000 });
    running += 29 * 60_000;
    await expect(unlockStaff(d, '222222')).rejects.toMatchObject({ reason: 'locked', waitMs: 60_000 });
    running += 60_000;
    expect(await reason('222222')).toBe('ok');
    // Ten ran out: ten more tries, and the tenth locks again.
    const next = await guess(10);
    expect(next.slice(0, 9).every((r) => r === 'wrong')).toBe(true);
    expect(next[9]).toBe('locked');
  });
});
