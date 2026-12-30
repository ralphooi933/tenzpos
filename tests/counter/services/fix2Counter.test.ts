import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { ownKeyFor } from '../../../src/counter/services/approvalKeys';
import { lockedMessage, PinError } from '../../../src/counter/services/errors';
import { quickAddMember, TOPUP_OTHER_METHOD, topUpCredit } from '../../../src/counter/services/members';
import { hashPin, unlockStaff, verifyApproverPin } from '../../../src/counter/services/pin';
import { openShift } from '../../../src/counter/services/shift';
import { canDiscount, discountPercent, grantsOf } from '../../../src/domain/permissions';
import { deriveProofKey } from '../../../src/shared/pinHash';
import { testDeps } from '../helpers';

/* The hour limit on wrong PINs, a discount at a role limit, a repeated top-up and the approval key after a PIN change. */

let deps: ReturnType<typeof testDeps>;
let aina: string;
let ben: string;
beforeEach(async () => {
  deps = testDeps();
  [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
});

describe('the hour limit on wrong PINs', () => {
  it('never counts correct PINs, however many', async () => {
    for (let i = 0; i < 40; i++) await unlockStaff(deps, i % 2 ? '222222' : '333333');
    await expect(unlockStaff(deps, '999999')).rejects.toMatchObject({ reason: 'wrong' });
  });

  it('tries only 20 wrong PINs in an hour, one attempt after another for the whole hour', async () => {
    let checked = 0;
    // Nothing expires within these 60 minutes, so the list's length is the number of PINs checked.
    const listed = async () => (((await deps.db.meta.get('pinWrongHour'))?.value ?? []) as number[]).length;
    for (let minute = 0; minute < 60; minute++) {
      while ((await unlockStaff(deps, '999999').catch((e: PinError) => e.reason)) !== 'locked');
      checked = await listed();
      deps.advance(60_000);
    }
    expect(checked).toBe(20);
  });

  it('says how long to wait, in minutes', () => {
    expect(lockedMessage(new PinError('locked', 5 * 60_000))).toBe('Too many tries \u2014 wait 5 minutes');
    expect(lockedMessage(new PinError('locked', 41 * 60_000 + 1))).toBe('Too many tries \u2014 wait 42 minutes');
    expect(lockedMessage(new PinError('locked', 500))).toBe('Too many tries \u2014 wait 1 minute');
  });
});

describe('a discount at a role limit', () => {
  it('is allowed exactly when it is no more than the limit rounded to the sen', () => {
    const bad: string[] = [];
    for (const limit of [0, 1, 5, 10, 15, 20, 33, 50, 99, 100]) {
      const g = grantsOf({ permissions: ['manual_discount'], maxDiscountPct: limit });
      for (const base of [1, 2, 3, 7, 49, 50, 51, 99, 101, 333, 335, 1000, 1999, 99_999]) {
        for (let sen = 1; sen <= base; sen += base > 2000 ? 37 : 1) {
          const want = sen <= Math.floor((base * limit + 50) / 100);
          if (canDiscount(g, discountPercent(sen, base)) !== want) bad.push(`${sen}/${base} at ${limit}%`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('a supervisor approves 67 sen on RM3.33 but not 68', async () => {
    await deps.db.roles.put({ id: 'sup', name: 'Supervisor', permissions: ['manual_discount'], maxDiscountPct: 20, preset: 'supervisor' });
    await deps.db.staff.update(ben, { roleId: 'sup' });
    await expect(verifyApproverPin(deps, '333333', 'manual_discount', discountPercent(67, 333))).resolves.toMatchObject({ id: ben });
    await expect(verifyApproverPin(deps, '333333', 'manual_discount', discountPercent(68, 333))).rejects.toMatchObject({ reason: 'wrong' });
  });
});

describe('a repeated top-up', () => {
  const setup = async () => {
    await openShift(deps, aina, 10_000);
    const { member } = await quickAddMember(deps, { name: 'Aisyah', phone: '012-345 6789' });
    return { memberId: member.id, amountSen: 5000, method: 'card' as const, staffId: aina, requestId: 'r1' };
  };

  it('with the same method returns the one already made', async () => {
    const args = await setup();
    const first = await topUpCredit(deps, args);
    expect((await topUpCredit(deps, args)).id).toBe(first.id);
    expect(await deps.db.memberTopups.count()).toBe(1);
  });

  it('with another method says so and takes nothing', async () => {
    const args = await setup();
    await topUpCredit(deps, args);
    await expect(topUpCredit(deps, { ...args, method: 'cash' })).rejects.toThrow(TOPUP_OTHER_METHOD);
    expect(await deps.db.memberTopups.count()).toBe(1);
    expect(await deps.db.cashMovements.count()).toBe(0);
  });

  it('is checked again inside the transaction when two arrive together', async () => {
    const args = await setup();
    const out = await Promise.allSettled([topUpCredit(deps, args), topUpCredit(deps, { ...args, method: 'duitnow' })]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((out.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason)).toContain('another payment method');
    expect(await deps.db.memberTopups.count()).toBe(1);
  });
});

describe('the key after a PIN change', () => {
  it('signing in with the new PIN replaces a key still held from an approval', async () => {
    await verifyApproverPin(deps, '222222', 'sell');
    const pin = await hashPin('444444', 1000);
    await deps.db.staff.update(aina, { pin });
    await unlockStaff(deps, '444444');
    expect(ownKeyFor(deps, aina)!.key).toEqual(await deriveProofKey('444444', pin));
  });
});
