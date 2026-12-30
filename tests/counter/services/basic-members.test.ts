import { describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { memberDelta, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { openShift } from '../../../src/counter/services/shift';
import { testDeps } from '../helpers';

describe('basic members fixes', () => {
  it('a part refund brings back its share of the points spent, and the last refund the rest', async () => {
    const deps = testDeps();
    await deps.db.sales.add({ id: 's', memberId: 'm', pointsEarned: 0, pointsRedeemed: 100 } as never);
    await deps.db.saleLines.bulkAdd([0, 1, 2].map((i) => ({ id: `l${i}`, saleId: 's', qty: 1, netSen: 100 })) as never);
    const refunds = [0, 1, 2].map((i) => ({
      id: `r${i}`, saleId: 's', method: 'cash', totalSen: 100, createdAt: `2026-01-0${i + 1}`, lines: [{ saleLineId: `l${i}`, qty: 1, netSen: 100 }],
    }));
    await deps.db.refunds.bulkAdd(refunds as never);
    const back: number[] = [];
    for (const refund of refunds) back.push((await memberDelta(deps, { kind: 'refund', refund } as never))!.points);
    expect(back).toEqual([33, 33, 34]);
  });

  it('a cash top-up by a role without cash in/out writes nothing until a manager allows it', async () => {
    const deps = testDeps();
    const staff = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, staff, 0);
    await deps.db.roles.put({ id: 'seller', name: 'Seller', permissions: ['sell'], maxDiscountPct: 0 } as never);
    await deps.db.staff.put({ ...(await deps.db.staff.get(staff))!, id: 'sel', role: 'staff' as never, roleId: 'seller' });
    const { member } = await quickAddMember(deps, { name: 'Aisyah', phone: '0123456789' });
    const args = { memberId: member.id, amountSen: 500, method: 'cash' as const, staffId: 'sel', requestId: 'q' };
    await expect(topUpCredit(deps, args)).rejects.toThrow(/cash in\/out/);
    expect(await deps.db.cashMovements.count()).toBe(0);
    await topUpCredit(deps, { ...args, approvedBy: staff });
    expect((await deps.db.cashMovements.toArray())[0]!.reason).toBe('Store credit top-up');
    expect((await deps.db.memberTopups.toArray())[0]).toMatchObject({ staffId: 'sel' });
  });
});
