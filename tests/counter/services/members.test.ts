import { beforeEach, describe, expect, it } from 'vitest';
import { maskMyPhone, type CartInput } from '../../../src/domain';
import { pushOutbox } from '../../../src/counter/sync/push';
import { seedDemo } from '../../../src/counter/db/seed';
import { NoOpenShiftError, ValidationError } from '../../../src/counter/services/errors';
import { findMemberOnline, memberView, pendingDeltas, quickAddMember, searchMembers, topUpCredit } from '../../../src/counter/services/members';
import { completeSale } from '../../../src/counter/services/sales';
import { getOpenShift, openShift } from '../../../src/counter/services/shift';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

const cart = (over: Partial<CartInput> = {}): CartInput => ({
  lines: [{ lineId: 'l1', variantId: 'croissant', qty: 2, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
  ...over,
});

describe('counter members and loyalty', () => {
  let deps: T;
  let staff: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    staff = seeded.staffIds[0]!;
    await openShift(deps, staff, 10000);
    await deps.db.loyaltySettings.put({ id: 'loyalty', enabled: true, earnPointsPerRm: 1, redeemPointsPerRm: 100, minRedeemPoints: 100, expiryMonths: null });
    await deps.db.memberTiers.put({ id: 'silver', name: 'Silver', minSpendSen: 1000, multiplierBp: 20000 });
  });

  const add = (phone = '012-345 6789', name = 'Aisyah') => quickAddMember(deps, { name, phone }).then((r) => r.member);
  const give = (id: string, patch: object) => deps.db.members.update(id, patch);

  it('quick-add stores the member locally with a masked phone and queues one sync action carrying only phone and name', async () => {
    const m = await add();
    expect(m).toMatchObject({ phone: '+60123456789', phoneMask: '012-***-6789', name: 'Aisyah' });
    expect(m).not.toHaveProperty('email');
    const queued = (await deps.db.outbox.toArray()).filter((r) => r.kind === 'member');
    expect(queued).toHaveLength(1);
    const { toServer } = await import('../../../src/counter/sync/mapping');
    const call = toServer(queued[0]!.payload, 'T1');
    expect(Object.keys((call.payload as { member: object }).member).sort()).toEqual(['created_at', 'device_id', 'id', 'joined_on', 'name', 'phone']);
  });

  it('keeps no phone hash: a number added here matches only while it is unsynced, a server member by name or last four digits', async () => {
    const m = await add();
    expect(m).not.toHaveProperty('phoneHash');
    expect((await quickAddMember(deps, { name: 'x', phone: '012 345 6789' })).existing).toBe(true);
    await deps.db.members.put({ id: 'srv', name: 'Server One', phoneMask: maskMyPhone('+60187654321'), tierId: null, pointsBalance: 5, creditBalanceSen: 0, active: true });
    // The full number of a member the server holds is not recognised on the tablet (it has nothing to compare it with).
    expect(await searchMembers(deps, '018-765 4321')).toEqual([]);
    expect(await searchMembers(deps, '0187')).toEqual([]);
    expect((await searchMembers(deps, '4321')).map((x) => x.id)).toEqual(['srv']);
    expect((await searchMembers(deps, 'server')).map((x) => x.id)).toEqual(['srv']);
    // A synced member (phone removed) is no longer found by its full number either.
    await deps.db.members.update(m.id, { phone: undefined });
    expect(await searchMembers(deps, '012-345 6789')).toEqual([]);
  });

  it('looks the same number up online without creating a second copy of a member added here', async () => {
    const mine = await add('017-111 2233', 'Local');
    const row = { id: 'srv', name: 'Far Away', phone_mask: '017-***-2233', tier_id: null, points_balance: 0, credit_balance_sen: 0, active: true };
    expect((await findMemberOnline(deps, async () => row, '0171112233'))!.id).toBe(mine.id);
    expect(await deps.db.members.get('srv')).toBeUndefined();
  });

  it('adding the same phone again returns the member already there', async () => {
    const a = await add();
    const again = await quickAddMember(deps, { name: 'Someone else', phone: '+60 12 345 6789' });
    expect(again).toMatchObject({ existing: true, member: { id: a.id } });
    expect(await deps.db.members.count()).toBe(1);
  });

  it('rejects a name or phone that is not valid', async () => {
    await expect(quickAddMember(deps, { name: '  ', phone: '0123456789' })).rejects.toThrow(ValidationError);
    await expect(quickAddMember(deps, { name: 'A', phone: '12345' })).rejects.toThrow(ValidationError);
  });

  it('searches by the full number in any form, the last four digits, and by name', async () => {
    const m = await add();
    await add('019-876 5432', 'Wei Ming');
    expect((await searchMembers(deps, '+60 12-345 6789')).map((x) => x.id)).toEqual([m.id]);
    expect((await searchMembers(deps, '5432')).map((x) => x.name)).toEqual(['Wei Ming']);
    expect((await searchMembers(deps, 'aisy')).map((x) => x.id)).toEqual([m.id]);
    expect(await searchMembers(deps, '0123456')).toEqual([]);
    expect(await searchMembers(deps, '')).toEqual([]);
  });

  it('looks a number up on the server when it is not here, and keeps the answer; nothing for a stranger', async () => {
    const row = { id: 'srv', name: 'Far Away', phone_mask: '017-***-2233', phone_hash: 'leaked', phone_salt: 's', phone: '+60171112233', tier_id: null, points_balance: 40, credit_balance_sen: 0, active: true };
    const calls: unknown[] = [];
    const rpc = async (name: string, args: Record<string, unknown>) => {
      calls.push([name, args]);
      return args.p_phone === '+60171112233' ? row : null;
    };
    expect(await findMemberOnline(deps, rpc, '017-111 2233')).toMatchObject({ id: 'srv', phoneMask: '017-***-2233', pointsBalance: 40 });
    expect(await deps.db.members.get('srv')).toBeDefined();
    // Whatever else a server row carried, the tablet keeps no hash and no full number.
    expect(JSON.stringify(await deps.db.members.get('srv'))).not.toMatch(/leaked|phoneHash|phone_hash|60171112233/);
    expect(await findMemberOnline(deps, rpc, '0199999999')).toBeNull();
    expect(calls[0]).toEqual(['member_lookup', { p_phone: '+60171112233' }]);
  });

  it('points owed: shown as negative, and nothing can be redeemed', async () => {
    const m = await add();
    await give(m.id, { pointsBalance: -20 });
    expect((await memberView(deps, m.id))!.pointsAvailable).toBe(-20);
    await expect(
      completeSale(deps, { requestId: 'o1', staffId: staff, cart: cart({ memberId: m.id, redeemPoints: 100, pointsDiscountSen: 100 }), tenderedSen: null }),
    ).rejects.toThrow(ValidationError);
    // Earning on a sale still works and pays the debt down once the server has applied it.
    const r = await completeSale(deps, { requestId: 'o2', staffId: staff, cart: cart({ memberId: m.id }), tenderedSen: null });
    expect(r.sale.pointsEarned).toBe(9);
    expect((await memberView(deps, m.id))!.pointsAvailable).toBe(-11);
  });

  it('balances are provisional while something is queued or the member is not synced yet', async () => {
    const m = await add();
    expect((await memberView(deps, m.id))!.provisional).toBe(true);
    await deps.db.members.put({ ...m, phone: undefined });
    await deps.db.outbox.clear();
    expect((await memberView(deps, m.id))!.provisional).toBe(false);
    const r = await completeSale(deps, { requestId: 'p1', staffId: staff, cart: cart({ memberId: m.id }), tenderedSen: null });
    expect(r.sale.loyaltyReceipt?.provisional).toBe(false);
    expect((await memberView(deps, m.id))!.provisional).toBe(true);
  });

  it('a top-up must name a real payment method', async () => {
    const m = await add();
    await expect(topUpCredit(deps, { memberId: m.id, amountSen: 100, method: 'credit', staffId: staff, requestId: 'a' })).rejects.toThrow(ValidationError);
    await expect(topUpCredit(deps, { memberId: m.id, amountSen: 100, method: 'bitcoin' as never, staffId: staff, requestId: 'b' })).rejects.toThrow(ValidationError);
  });

  it('two tablets add the same phone: the server answers conflict and every queued reference moves to the server member', async () => {
    const temp = await add();
    await topUpCredit(deps, { memberId: temp.id, amountSen: 500, method: 'card', staffId: staff, requestId: 'tp' });
    const sale = await completeSale(deps, { requestId: 'cs', staffId: staff, cart: cart({ memberId: temp.id }), tenderedSen: null });
    // A sale this tablet could not send is also on the problem list; its copy moves too.
    const queuedSale = (await deps.db.outbox.toArray()).find((r) => r.kind === 'sale')!;
    await deps.db.syncProblems.add({ row: { ...queuedSale, seq: undefined, actionId: 'old' }, error: 'x', at: deps.now().toISOString() });
    const sent: Array<{ name: string; p: Record<string, any> }> = [];
    const transport = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        const p = args.p as Record<string, any>;
        sent.push({ name, p });
        if (name === 'sync_push_member') return { status: 'conflict', memberId: 'server-member' };
        if (name === 'sync_push_sale') return { status: 'ok', voucherStatus: 'none', voucherUsedCount: null };
        return { status: 'ok' };
      },
    };
    await pushOutbox(deps, transport, 'T1');
    expect(sent.find((x) => x.name === 'sync_push_sale')!.p.sale.member_id).toBe('server-member');
    expect(sent.find((x) => x.name === 'sync_push_member_topup')!.p.topup.member_id).toBe('server-member');
    expect((await deps.db.sales.get(sale.sale.id))!.memberId).toBe('server-member');
    expect((await deps.db.memberTopups.toArray())[0]!.memberId).toBe('server-member');
    expect((await deps.db.syncProblems.toArray())[0]!.row.payload).toMatchObject({ sale: { memberId: 'server-member' } });
    expect(await deps.db.members.get(temp.id)).toBeUndefined();
  });

  it('remapping is safe to run twice', async () => {
    const temp = await add();
    await completeSale(deps, { requestId: 'cs', staffId: staff, cart: cart({ memberId: temp.id }), tenderedSen: null });
    const { remapMember, memberRemapTables } = await import('../../../src/counter/sync/memberRemap');
    for (let i = 0; i < 2; i++) await deps.db.transaction('rw', memberRemapTables(deps.db), () => remapMember(deps.db, temp.id, 'server-member'));
    expect((await deps.db.sales.toArray())[0]!.memberId).toBe('server-member');
  });

  it('a sale for a member earns points (tier multiplier included) and keeps a receipt snapshot', async () => {
    const m = await add();
    const r = await completeSale(deps, { requestId: 's1', staffId: staff, cart: cart({ memberId: m.id }), tenderedSen: null });
    expect(r.sale.pointsEarned).toBe(9);
    expect(r.sale.memberId).toBe(m.id);
    await give(m.id, { tierId: 'silver' });
    const r2 = await completeSale(deps, { requestId: 's2', staffId: staff, cart: cart({ memberId: m.id }), tenderedSen: null });
    expect(r2.sale.pointsEarned).toBe(18);
  });

  it('a sale without a member earns nothing', async () => {
    const r = await completeSale(deps, { requestId: 's1', staffId: staff, cart: cart(), tenderedSen: null });
    expect(r.sale.memberId).toBeUndefined();
    expect(r.sale.pointsEarned ?? 0).toBe(0);
  });

  it('redeems points as a bill discount and counts the queued sale against the balance', async () => {
    const m = await add();
    await give(m.id, { pointsBalance: 300 });
    const r = await completeSale(deps, {
      requestId: 's1',
      staffId: staff,
      cart: cart({ memberId: m.id, redeemPoints: 100, pointsDiscountSen: 100 }),
      tenderedSen: null,
    });
    expect(r.sale.pointsRedeemed).toBe(100);
    expect(r.sale.summary.totalSen).toBe(800);
    // 300 - 100 + 8 earned, none of it yet on the server's balance.
    expect((await memberView(deps, m.id))!.pointsAvailable).toBe(208);
    expect(await pendingDeltas(deps, m.id)).toMatchObject({ points: -92 });
  });

  it('refuses to redeem more than the member has, below the minimum, or with a wrong discount', async () => {
    const m = await add();
    await give(m.id, { pointsBalance: 150 });
    const go = (redeem: number, sen: number) =>
      completeSale(deps, { requestId: `r${redeem}-${sen}`, staffId: staff, cart: cart({ memberId: m.id, redeemPoints: redeem, pointsDiscountSen: sen }), tenderedSen: null });
    await expect(go(200, 200)).rejects.toThrow(ValidationError);
    await expect(go(50, 50)).rejects.toThrow(ValidationError);
    await expect(go(100, 90)).rejects.toThrow(ValidationError);
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('redeem or credit without a member is refused', async () => {
    await expect(completeSale(deps, { requestId: 'a', staffId: staff, cart: cart({ redeemPoints: 100, pointsDiscountSen: 100 }), tenderedSen: null })).rejects.toThrow(ValidationError);
    await expect(completeSale(deps, { requestId: 'b', staffId: staff, cart: cart({ paymentMethod: 'credit' }), tenderedSen: null })).rejects.toThrow(ValidationError);
  });

  it('a card top-up queues an action; a cash top-up also puts the money in the drawer; neither twice', async () => {
    const m = await add();
    await topUpCredit(deps, { memberId: m.id, amountSen: 2000, method: 'card', staffId: staff, requestId: 'tp1' });
    await topUpCredit(deps, { memberId: m.id, amountSen: 2000, method: 'card', staffId: staff, requestId: 'tp1' });
    expect(await deps.db.memberTopups.count()).toBe(1);
    const before = await deps.db.cashMovements.count();
    await topUpCredit(deps, { memberId: m.id, amountSen: 1000, method: 'cash', staffId: staff, requestId: 'tp2' });
    await topUpCredit(deps, { memberId: m.id, amountSen: 1000, method: 'cash', staffId: staff, requestId: 'tp2' });
    expect(await deps.db.cashMovements.count()).toBe(before + 1);
    expect((await memberView(deps, m.id))!.creditAvailableSen).toBe(3000);
  });

  it('a cash top-up needs an open shift', async () => {
    const m = await add();
    const shift = (await getOpenShift(deps))!;
    await deps.db.shifts.update(shift.id, { closedAt: deps.now().toISOString() } as never);
    await expect(topUpCredit(deps, { memberId: m.id, amountSen: 500, method: 'cash', staffId: staff, requestId: 'x' })).rejects.toThrow(NoOpenShiftError);
  });

  it('pays a whole sale from credit, and refuses when credit is short', async () => {
    const m = await add();
    await topUpCredit(deps, { memberId: m.id, amountSen: 500, method: 'card', staffId: staff, requestId: 'tp1' });
    const pay = (id: string) => completeSale(deps, { requestId: id, staffId: staff, cart: cart({ memberId: m.id, paymentMethod: 'credit' }), tenderedSen: null });
    await expect(pay('c1')).rejects.toThrow(ValidationError);
    await topUpCredit(deps, { memberId: m.id, amountSen: 1000, method: 'card', staffId: staff, requestId: 'tp2' });
    const r = await pay('c2');
    expect(r.sale.creditUsedSen).toBe(900);
    expect((await memberView(deps, m.id))!.creditAvailableSen).toBe(600);
  });
});
