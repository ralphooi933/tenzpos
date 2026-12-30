// Drawer money where shifts, outlets and the books' first day meet.
import { beforeEach, describe, expect, it } from 'vitest';
import { at, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, setup, write } from './books-drawer-kit';
import { as } from './harness';
const k = setup();
beforeEach(async () => { await k.begin(); });
const open = (cash: number) => write(k.s, { op: 'opening', amounts: { cash } });
/** The owner says T2 uses T1's drawer, before either has opened a shift. */
async function share() { await as(k.s.db, k.s.owner, (tx) => tx.query(`select bo_set_device_drawer('T2', 'T1')`)); }

describe('two tablets set to share one drawer: it has one open shift at a time', () => {
  // The owner says T2 uses T1's drawer, before either has opened a shift.
  beforeEach(share);
  it('T1 in the morning and T2 in the evening', async () => {
    await enable(k.s, 20); await open(10000);
    await k.shift('m1', 'T1', at(5, 8), 10000, at(5, 14), 10000, 10000);
    await k.shift('e1', 'T2', at(5, 15), 10000, at(5, 22), 10000, 10000);
    await k.shift('m2', 'T1', at(4, 8), 10000, at(4, 14), 10000, 10000);
    // RM100 in the one drawer, never touched.
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
    expect(await k.items()).toEqual([]);
  });
  it('the other tablet cannot have its own drawer open beside it', async () => {
    await k.shift('m1', 'T1', at(5, 8), 10000, null, null, null);
    await expect(k.shift('e1', 'T2', at(5, 9), 10000, null, null, null)).rejects.toThrow(/shift already open/);
  });
  it('a new tablet replaces a broken one', async () => {
    await enable(k.s, 20); await open(10000);
    await k.shift('m1', 'T1', at(5, 8), 10000, at(5, 14), 10000, 10000);
    await k.shift('n1', 'T2', at(1, 8), 10000, null, null, null);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
  });
});

describe('the start of the books (each till in its own outlet)', () => {
  beforeEach(() => k.twoOutlets());
  it('Q-a: both drawers typed into the opening cash, the second till opens later', async () => {
    await enable(k.s, 20); await open(80000);
    await k.shift('a', 'T1', at(20, 9), 50000, at(20, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 30000 }); // documents the time in between
    await k.shift('b', 'T2', at(15, 9), 30000, at(15, 21), 30000, 30000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('Q-a: the same when both tills were already used before the start', async () => {
    await k.shift('a0', 'T1', at(22, 9), 50000, at(22, 21), 50000, 50000);
    await k.shift('b0', 'T2', at(22, 9), 30000, at(22, 21), 30000, 30000);
    await enable(k.s, 20); await open(80000);
    await k.shift('b', 'T2', at(19, 9), 30000, at(19, 21), 30000, 30000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('one till\'s shift runs over midnight into the first day, the other till opens normally', async () => {
    await k.shift('b', 'T2', at(21, 18), 30000, at(20, 1), 30000, 30000);
    await enable(k.s, 20); await open(80000);
    await k.shift('a', 'T1', at(20, 9), 50000, at(20, 21), 50000, 50000);
    await k.shift('b2', 'T2', at(20, 18), 30000, at(20, 23), 30000, 30000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('S1b: a till whose shift is still open since before the start, the other opens', async () => {
    await k.shift('b', 'T2', at(25, 9), 30000, null, null, null);
    await enable(k.s, 20); await open(80000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('the second till\'s first float carried from the first till\'s last closing before the start', async () => {
    await k.shift('a0', 'T1', at(21, 9), 50000, at(21, 21), 50000, 50000);
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(20, 9), 40000, at(20, 21), 40000, 40000);
    await k.shift('b', 'T2', at(20, 10), 10000, at(20, 21), 10000, 10000);
    await expect(k.move({ from: 'cash', to: 'cash', amount_sen: 10000, after_shift_id: 'a0', date: dayOf(20) })).rejects.toThrow(/closed before the books started/);
    expect((await k.look({ op: 'shifts' })).rows.map((r: any) => r.id)).not.toContain('a0');
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
  });
  it('S2b: taken after the last closing before the start, dated inside the books', async () => {
    await k.shift('a0', 'T1', at(21, 9), 50000, at(21, 21), 50000, 50000);
    await enable(k.s, 20); await open(50000);
    await expect(k.move({ from: 'cash', to: 'owner', amount_sen: 40000, after_shift_id: 'a0', date: dayOf(20) })).rejects.toThrow(/closed before the books started/);
    // As the message says.
    await k.move({ from: 'cash', to: 'owner', amount_sen: 40000, date: dayOf(20) });
    await k.shift('a', 'T1', at(20, 9), 10000, at(20, 21), 10000, 10000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
  });
  it('money said to be from before the start, then the start moves before it', async () => {
    await enable(k.s, 10);
    await k.shift('a', 'T1', at(12, 9), 10000, at(12, 21), 10000, 10000);
    await k.expense({ date: dayOf(11), amount_sen: 3000 });
    await k.shift('b', 'T1', at(9, 9), 10000, at(9, 21), 7000, 7000);
    await k.cash('m', 'b', 'T1', 'cash_out', 3000, at(9, 12));
    await k.move({ from: 'cash', to: 'opening', amount_sen: 3000, date: dayOf(9), link: { kind: 'cash', id: 'm' } });
    await enable(k.s, 15);
    expect(await k.books('opening_difference', 'drawer_open')).toEqual({ opening_difference: 0, drawer_open: -10000 });
    expect(await q(k.s, 'select from_pot from money_moves where cancelled_at is null')).toEqual([]);
  });
});

describe('shifts', () => {
  // Shift a runs over midnight: opened at 23:00 yesterday, with the top-up taken at 00:00 today.
  it('a shift closed by itself when the next opened, with a cash top-up in it', async () => {
    await enable(k.s, 20);
    await push(k.s.db, k.s.t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'Mei' } });
    await k.shift('a', 'T1', at(1, 23), 10000, null, null, null);
    await push(k.s.db, k.s.t1, 'sync_push_member_topup', { action_id: randomUUID(), topup: { id: 'tp1', device_id: 'T1', request_id: 'rq1', member_id: 'm1', amount_sen: 5000, method: 'cash', note: '', created_at: at(0, 0) } });
    await k.shift('b', 'T1', new Date().toISOString(), 15000, null, null, null);
    // The first float against an opening cash never typed is an opening difference; the RM50 top-up is in both ends.
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 15000, drawer_open: 0, opening_difference: -10000 });
  });
  it('S4b: a top-up on the outlet\'s other tablet is in the same drawer, and counted once', async () => {
    await enable(k.s, 20);
    await push(k.s.db, k.s.t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm1', device_id: 'T1', phone: '+60123456789', name: 'Mei' } });
    await k.shift('a', 'T1', at(1, 23), 10000, null, null, null);
    await push(k.s.db, k.s.t2, 'sync_push_member_topup', { action_id: randomUUID(), topup: { id: 'tp1', device_id: 'T2', request_id: 'rq1', member_id: 'm1', amount_sen: 5000, method: 'cash', note: '', created_at: at(0, 0) } });
    await k.shift('b', 'T1', new Date().toISOString(), 15000, null, null, null);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 15000, drawer_open: 0 });
  });
  it('a count short, explained, then corrected to over: the list shows the rest', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(5, 9), 0, at(5, 21), 10000, 5000);
    await k.expense({ amount_sen: 5000, date: dayOf(5), link: { kind: 'count', id: 'a' } });
    await k.shift('a', 'T1', at(5, 9), 0, at(5, 21), 10000, 15000, 1);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 5000, drawer_open: -10000 });
    expect(await k.items()).toEqual([['count', 'a', 5000, 5000]]);
    expect((await k.drawer()).records).toHaveLength(1);
  });
  it('a record larger than one till record can still be named for the second', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(5, 9), 10000, null, null, null);
    await k.cash('m1', 'a', 'T1', 'cash_out', 5000, at(5, 10));
    await k.cash('m2', 'a', 'T1', 'cash_out', 3000, at(5, 11));
    await k.expense({ amount_sen: 8000, date: dayOf(5), link: { kind: 'cash', id: 'm1' } });
    expect((await k.items()).filter((i: any) => i[0] === 'cash')).toEqual([['cash', 'm2', -3000, 3000]]);
    expect((await k.drawer()).records).toHaveLength(1);
  });
});

describe('after the till is no longer used', () => {
  it('an event shop pays from the takings a week after the last closing', async () => {
    await enable(k.s, 30);
    await k.shift('a', 'T1', at(20, 9), 0, at(20, 21), 50000, 50000);
    await k.cash('m', 'a', 'T1', 'cash_in', 50000, at(20, 12));
    await k.move({ from: 'owner', to: 'cash', amount_sen: 50000, date: dayOf(20), link: { kind: 'cash', id: 'm' } });
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
    // What the screen chooses for this (tests/backoffice/ui/books-drawer.test.tsx).
    await k.expense({ amount_sen: 20000, date: dayOf(13), after_shift_id: 'a' });
    // RM500 counted, RM200 paid: RM300 is there. The page to explain drawer money has nothing to offer for it.
    expect(await k.items()).toEqual([]);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 30000, drawer_open: 0 });
  });
  it('S7b: "after closing" can still be chosen three months after the last event', async () => {
    await enable(k.s, 120);
    await k.shift('a', 'T1', at(90, 9), 0, at(90, 21), 50000, 50000);
    expect((await k.look({ op: 'shifts' })).rows.map((r: any) => r.id)).toEqual(['a']);
  });
});

describe('rights', () => {
  it('a manager who may not say "before the books" may not cancel it either', async () => {
    const { manager, limit } = await import('../server/books-ap-kit');
    await enable(k.s, 20);
    const m = await manager(k.s); await limit(k.s, m, ['bookkeeping']);
    const x = await k.move({ from: 'cash', to: 'opening' });
    await expect(k.move({ from: 'cash', to: 'opening' }, m)).rejects.toThrow(/owner or the accountant/);
    await expect(k.money({ op: 'move_cancel', id: x.id, reason: 'x' }, m)).rejects.toThrow(/owner or the accountant/);
  });
});

describe('two tablets taking turns at one drawer', () => {
  beforeEach(async () => { await share(); await enable(k.s, 20); await open(10000); });
  const turns = async (days: number) => { for (let d = days; d > 0; d -= 1) { await k.shift(`m${d}`, 'T1', at(d, 8), 10000, at(d, 14), 10000, 10000); await k.shift(`e${d}`, 'T2', at(d, 15), 10000, at(d, 22), 10000, 10000); } };

  it('taken to the bank at each closing by the other tablet: cash follows the one drawer', async () => {
    // Day 3: T1 starts with 100, is 200 over and leaves 300; T2 opens with it, banks 200 (typed at the till), leaves 100; T1 opens with 100 the next day.
    await k.shift('m3', 'T1', at(3, 8), 10000, at(3, 14), 10000, 30000);
    await k.shift('e3', 'T2', at(3, 15), 30000, null, null, null);
    await k.cash('b', 'e3', 'T2', 'cash_out', 20000, at(3, 16));
    await k.shift('e3', 'T2', at(3, 15), 30000, at(3, 22), 10000, 10000, 1);
    await k.shift('m2', 'T1', at(2, 8), 10000, null, null, null);
    expect(await k.books('cash')).toEqual({ cash: 10000 });
  });
  it('a week of turns: nothing to explain', async () => {
    await turns(7);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 10000, drawer_open: 0, opening_difference: -10000 });
    expect(await k.items()).toEqual([]);
  });
  it('the till tried on one day only, then costs written by hand for months', async () => {
    await k.shift('try', 'T1', at(15, 9), 10000, at(15, 10), 10000, 10000);
    // What the screen chooses for each of these.
    for (const d of [10, 5, 2]) await k.expense({ date: dayOf(d), amount_sen: 2000, after_shift_id: 'try' });
    // RM60 was paid out of the drawer; no till will ever count it.
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 4000, drawer_open: 0 });
  });
});

describe('the first float against the typed opening cash', () => {
  const figures = () => k.books('cash', 'drawer_open', 'opening_difference');
  it('one outlet: an opening difference, which the screen offers to correct', async () => {
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(5, 9), 45000, at(5, 21), 45000, 45000);
    expect(await figures()).toEqual({ cash: 45000, drawer_open: 0, opening_difference: -45000 });
    expect((await push(k.s.db, k.s.owner, 'bo_books', { op: 'opening' }) as any).firstShift).toEqual({ floatSen: 45000, sen: -5000, atStart: false });
    expect(await k.items()).toEqual([]);
    await open(45000);
    expect(await figures()).toEqual({ cash: 45000, drawer_open: 0, opening_difference: -45000 });
    expect((await push(k.s.db, k.s.owner, 'bo_books', { op: 'opening' }) as any).firstShift).toBeNull();
  });
  it('an outlet added later does not move it', async () => {
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(5, 9), 45000, at(5, 21), 45000, 45000);
    const was = await figures();
    await k.s.db.query(`insert into outlets (shop_id, name, code) values ($1, 'Two', 'TWO')`, [DEFAULT_SHOP]);
    expect(await figures()).toEqual(was);
  });
  it('two outlets: left to explain, and said that another till may not have opened', async () => {
    await k.twoOutlets();
    await enable(k.s, 20); await open(80000);
    await k.shift('a', 'T1', at(5, 9), 50000, at(5, 21), 50000, 50000);
    expect(await figures()).toEqual({ cash: 50000, drawer_open: 30000, opening_difference: -80000 });
    expect((await k.drawer()).items).toMatchObject([{ kind: 'gap', id: 'a', firstShift: true }]);
  });
  it.each([false, true])('a payment from before the till that was taken back is not in what the first float is compared with (handed back: %s)', async (handed) => {
    await enable(k.s, 20);
    const c = (await k.ar({ op: 'customer_save', request_id: randomUUID(), name: 'Maju', terms_days: 30 })).id as string;
    const { id } = await k.ar({ op: 'receipt', request_id: randomUUID(), customer_id: c, date: dayOf(10), method: 'cash', amount_sen: 1300, allocations: [] });
    await k.ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', ...(handed ? { handed_back: true } : {}) });
    await k.shift('a', 'T1', at(5, 9), 45000, at(5, 21), 45000, 45000);
    expect((await figures()).cash).toBe(45000);
  });
});
