import { beforeEach, describe, expect, it } from 'vitest';
import { saleAction, purgeProof } from './fixtures';
import { at, DEFAULT_SHOP, dayOf, enable, push, q, setup, write } from './books-drawer-kit';

// The first day of the books, and history clean-up: what the drawers held against the opening cash.
const k = setup();
beforeEach(async () => { await k.begin(); });
const open = (cash: number) => write(k.s, { op: 'opening', amounts: { cash } });
const opening = async () => (await push(k.s.db, k.s.owner, 'bo_books', { op: 'opening' }) as any);
/** The real call of the History screen. */
const clean = async (days: number) => {
  await k.s.db.exec(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0) on conflict do nothing`);
  await push(k.s.db, k.s.owner, 'bo_delete_history', purgeProof({ request_id: crypto.randomUUID(), staff_id: 'own1', before_date: dayOf(days), confirm: `DELETE HISTORY BEFORE ${dayOf(days)}` }));
};
const books = () => k.books('cash', 'drawer_open');
const all = () => k.books('cash', 'drawer_open', 'opening_difference');
const entries = async () => (await q(k.s, 'select count(*)::int as n from journal_entries'))[0].n;

describe('a shift running over midnight into the first day', () => {
  // RM100 float and RM400 put in before midnight: RM500 in the drawer when the books start. RM400 banked at closing.
  const night = async () => {
    await k.shift('n', 'T1', at(21, 18), 10000, null, null, null);
    await k.cash('c1', 'n', 'T1', 'cash_in', 40000, at(21, 22));
    await k.shift('n', 'T1', at(21, 18), 10000, at(20, 2), 50000, 50000, 1);
  };
  const next = async () => {
    await k.move({ from: 'cash', to: 'bank', amount_sen: 40000, date: dayOf(20), after_shift_id: 'n' });
    await k.shift('d', 'T1', at(20, 18), 10000, at(20, 23), 10000, 10000);
    await k.shift('e', 'T1', at(19, 18), 10000, at(19, 23), 10000, 10000);
  };
  it('offers what the drawer held, and the books then hold the drawer', async () => {
    await night(); await enable(k.s, 20); await next();
    const o = await opening();
    expect(o.suggest.cash).toBe(50000);
    await open(o.suggest.cash);
    expect(await books()).toEqual({ cash: 10000, drawer_open: 0 });
    expect((await opening()).firstShift).toBeNull();
  });
  it('holds the drawer with no opening cash typed, and says so', async () => {
    await night(); await enable(k.s, 20); await next();
    expect(await books()).toEqual({ cash: 10000, drawer_open: 0 });
    await open(30000);
    expect((await opening()).firstShift).toEqual({ floatSen: 50000, sen: 20000, atStart: true });
    expect(await books()).toEqual({ cash: 10000, drawer_open: 0 });
  });
  it('counts both drawers when two outlets ran over the start', async () => {
    await k.twoOutlets(); await night();
    await k.shift('t', 'T2', at(21, 18), 30000, at(20, 1), 30000, 30000);
    await enable(k.s, 20);
    await k.shift('t2', 'T2', at(19, 18), 30000, at(19, 23), 30000, 30000);
    expect((await k.books('cash')).cash).toBe(80000);
    expect((await opening()).suggest.cash).toBe(80000);
  });
  it('leaves the opening cash alone while another drawer was closed at the start, until that one opens', async () => {
    await k.twoOutlets();
    await k.shift('t', 'T2', at(25, 9), 30000, at(25, 21), 30000, 30000);
    await night(); await enable(k.s, 20); await open(80000);
    expect((await k.books('cash')).cash).toBe(80000 + 0);
    await next();
    expect((await k.books('cash')).cash).toBe(40000);
  });
  it('takes the comparison back when a first shift arrives late', async () => {
    await k.twoOutlets(); await night(); await enable(k.s, 20); await open(80000);
    expect((await k.books('cash')).cash).toBe(50000);
    await k.shift('t', 'T2', at(19, 9), 30000, at(19, 21), 30000, 30000);
    expect(await books()).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('counts an outlet added after the start as new money', async () => {
    await night(); await enable(k.s, 20); await open(50000);
    await k.twoOutlets();
    await k.replica(`update outlets set created_at = '${at(10, 9)}' where code = 'TWO'`);
    await k.shift('t', 'T2', at(9, 9), 20000, at(9, 21), 20000, 20000);
    expect(await books()).toEqual({ cash: 70000, drawer_open: -20000 });
  });
  it('keeps it after clean-up has deleted that shift, and a corrected opening cash still moves it', async () => {
    await night(); await enable(k.s, 20); await open(30000);
    expect((await k.books('cash')).cash).toBe(50000);
    await clean(10);
    expect(await q(k.s, 'select 1 from shifts')).toEqual([]);
    expect((await k.books('cash')).cash).toBe(50000);
    await open(45000);
    expect(await books()).toEqual({ cash: 50000, drawer_open: 0 });
  });
});

describe('after closing and the start', () => {
  it('leaves a cost named after a closing from before the start out of the first comparison', async () => {
    await k.shift('a', 'T1', at(6, 9), 50000, at(6, 21), 50000, 50000);
    await enable(k.s, 5); await write(k.s, { op: 'disable' });
    await k.replica('delete from journal_lines; delete from journal_entries; delete from books_settings');
    await k.expense({ amount_sen: 8000, date: dayOf(5), after_shift_id: 'a' }).catch(() => undefined);
    await enable(k.s, 5); await open(50000);
    await k.shift('b', 'T1', at(5, 12), 42000, at(5, 21), 42000, 42000);
    expect((await k.books('cash')).cash).toBe(42000);
  });
});

describe('outlets', () => {
  it('ignores a switched-off outlet that was never used', async () => {
    await k.twoOutlets();
    await k.replica(`update outlets set active = false where code = 'TWO'`);
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(5, 9), 45000, at(5, 21), 45000, 45000);
    expect(await books()).toEqual({ cash: 45000, drawer_open: 0 });
    expect(await k.items()).toEqual([]);
  });
});

describe('history clean-up', () => {
  it('lets a corrected opening cash take the frozen first difference back', async () => {
    await k.shift('d2', 'T1', at(6, 9), 45000, at(6, 21), 45000, 45000);
    await enable(k.s, 5); await open(50000);
    await k.shift('j', 'T1', at(4, 9), 45000, at(4, 21), 45000, 45000);
    await k.books('cash'); await clean(5);
    await open(45000);
    expect(await books()).toEqual({ cash: 45000, drawer_open: 0 });
  });
  it('before the first shift inside the books: that shift is still compared with the opening cash', async () => {
    await k.shift('d1', 'T1', at(10, 9), 50000, at(10, 21), 50000, 50000);
    await k.shift('d2', 'T1', at(6, 9), 50000, at(6, 21), 50000, 50000);
    await enable(k.s, 5); await open(50000);
    await clean(5);
    await k.shift('j', 'T1', at(4, 9), 50000, at(4, 21), 50000, 50000);
    expect(await books()).toEqual({ cash: 50000, drawer_open: 0 });
  });
  it('compares the next shift of an outlet with what its deleted last shift left', async () => {
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    await k.books('cash'); await clean(10);
    expect(await q(k.s, 'select 1 from shifts')).toEqual([]);
    await k.shift('b', 'T1', at(3, 9), 49000, at(3, 21), 49000, 49000);
    expect(await books()).toEqual({ cash: 49000, drawer_open: 1000 });
  });
  it('keeps after-closing records of a deleted last shift, also one cancelled later', async () => {
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    const { id } = await k.move({ from: 'cash', to: 'bank', amount_sen: 20000, date: dayOf(18), after_shift_id: 'a' });
    await k.books('cash'); await clean(10);
    await k.shift('b', 'T1', at(3, 9), 30000, at(3, 21), 30000, 30000);
    expect(await books()).toEqual({ cash: 30000, drawer_open: 0 });
    await k.money({ op: 'move_cancel', id, reason: 'x' });
    expect(await books()).toEqual({ cash: 30000, drawer_open: 20000 });
  });
  it('keeps each outlet its own drawer through two clean-ups', async () => {
    await k.twoOutlets(); await enable(k.s, 40); await open(80000);
    await k.shift('a', 'T1', at(38, 9), 50000, at(38, 21), 50000, 50000);
    await k.shift('t', 'T2', at(38, 9), 30000, at(38, 21), 30000, 30000);
    await k.books('cash'); await clean(30);
    await k.shift('a2', 'T1', at(25, 9), 50000, at(25, 21), 50000, 45000);
    await k.books('cash'); await clean(20);
    await k.shift('a3', 'T1', at(3, 9), 45000, at(3, 21), 45000, 45000);
    await k.shift('t2', 'T2', at(3, 9), 30000, at(3, 21), 30000, 30000);
    expect(await books()).toEqual({ cash: 75000, drawer_open: 5000 });
  });
  it('counts a new outlet opened after a clean-up as new money', async () => {
    await k.twoOutlets();
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    await k.shift('a2', 'T1', at(8, 9), 50000, at(8, 21), 50000, 50000);
    await k.books('cash'); await clean(10);
    await k.shift('b', 'T2', at(3, 9), 20000, at(3, 21), 20000, 20000);
    expect(await books()).toEqual({ cash: 70000, drawer_open: -20000 });
  });
});

describe('an outlet that was closed as the books started', () => {
  const night = () => k.shift('n', 'T1', at(21, 18), 50000, at(20, 2), 50000, 50000);
  const next = () => k.shift('d', 'T1', at(19, 9), 50000, at(19, 21), 50000, 50000);
  const stopped = async (days: number, left: number, off: boolean) => {
    await k.twoOutlets();
    await k.shift('old', 'T2', at(days, 9), left, at(days, 21), left, left);
    if (off) await k.replica(`update outlets set active = false where code = 'TWO'`);
    await night(); await enable(k.s, 20); await next();
  };
  it.each([[70, false], [70, true], [28, false], [23, true]])('is not waited for when it closed %i days ago (switched off: %s)', async (days, off) => {
    await stopped(days, 0, off);
    expect((await books()).cash).toBe(50000);
  });
  it('is waited for when it closed within the 7 days before', async () => {
    await stopped(27, 20000, false); await open(70000);
    expect((await books()).cash).toBe(70000);
  });
  it('holds its drawer when it opens again long after: its float is then the first one', async () => {
    await stopped(70, 20000, false);
    expect((await books()).cash).toBe(50000);
    await k.shift('back', 'T2', at(5, 9), 20000, at(5, 21), 20000, 20000);
    expect((await books()).cash).toBe(70000);
    await open((await opening()).suggest.cash);
    expect((await opening()).suggest.cash).toBe(70000);
    expect(await books()).toEqual({ cash: 70000, drawer_open: 0 });
  });
});

describe('the opening cash offered with more than one outlet', () => {
  const two = async () => {
    await k.twoOutlets();
    await k.shift('a0', 'T1', at(25, 9), 50000, at(25, 21), 50000, 50000);
    await k.shift('b0', 'T2', at(25, 9), 30000, at(25, 21), 30000, 30000);
    await enable(k.s, 20);
  };
  const a1 = () => k.shift('a1', 'T1', at(19, 9), 50000, at(19, 21), 50000, 50000);
  const b1 = () => k.shift('b1', 'T2', at(18, 9), 30000, at(18, 21), 30000, 30000);
  const accepted = async () => {
    expect(await books()).toEqual({ cash: 80000, drawer_open: 0 });
    expect((await opening()).suggest.cash).toBe(80000);
  };
  it('is what both drawers were left with, before either has opened', async () => {
    await two();
    expect((await opening()).suggest.cash).toBe(80000);
    await open(80000); await a1(); await b1(); await accepted();
  });
  it('is the same once one has opened, and once both have', async () => {
    await two(); await a1();
    expect((await opening()).suggest.cash).toBe(80000);
    await b1();
    expect((await opening()).suggest.cash).toBe(80000);
    await open(80000); await accepted();
  });
  it('adds a drawer closed within 7 days to one running over the start', async () => {
    await k.twoOutlets();
    await k.shift('b0', 'T2', at(23, 9), 30000, at(23, 21), 30000, 30000);
    await k.shift('n', 'T1', at(21, 18), 50000, at(20, 2), 50000, 50000);
    await enable(k.s, 20);
    expect((await opening()).suggest.cash).toBe(80000);
    await open(80000); await k.shift('b1', 'T2', at(18, 9), 30000, at(18, 21), 30000, 30000);
    expect(await books()).toEqual({ cash: 80000, drawer_open: 0 });
  });
  it('is still both floats after history clean-up', async () => {
    await two(); await a1(); await b1(); await k.books('cash'); await clean(10);
    expect((await opening()).suggest.cash).toBe(80000);
  });
});

describe('the first day of the till', () => {
  // RM550 at first, RM50 paid from the cash box before the till was ever used, then the till opens with RM500.
  it('does not move to the start day of the books when the start is moved earlier', async () => {
    await k.expense({ amount_sen: 5000, date: dayOf(30) });
    await k.shift('n', 'T1', at(21, 18), 50000, at(20, 2), 50000, 50000);
    await enable(k.s, 20);
    expect(await all()).toEqual({ cash: 50000, drawer_open: 0, opening_difference: -50000 });
    await enable(k.s, 40); await open(55000);
    expect(await all()).toEqual({ cash: 50000, drawer_open: 0, opening_difference: -55000 });
  });
});

describe('the start of the books after history clean-up', () => {
  it('cannot move to before the deleted records, and says the earliest day', async () => {
    for (const d of [28, 24, 18]) await k.shift(`s${d}`, 'T1', at(d, 9), 90000, at(d, 21), 90000, 90000);
    await enable(k.s, 20); await open(90000); await k.books('cash'); await clean(23);
    const dmy = (d: number) => dayOf(d).split('-').reverse().join('/');
    await expect(enable(k.s, 29)).rejects.toThrow(`history clean-up deleted the records before ${dmy(23)}, so the earliest day the books can start is ${dmy(23)}`);
    await write(k.s, { op: 'disable' });
    await expect(enable(k.s, 24)).rejects.toThrow(`the earliest day the books can start is ${dmy(23)}`);
    await enable(k.s, 20);
    expect((await books()).cash).toBe(90000);
  });
  it('stays where it is when the history has been deleted past it', async () => {
    await k.shift('a', 'T1', at(18, 9), 90000, at(18, 21), 90000, 90000);
    await enable(k.s, 20); await open(90000); await k.books('cash'); await clean(10);
    await expect(enable(k.s, 29)).rejects.toThrow(`the earliest day the books can start is ${dayOf(20).split('-').reverse().join('/')}`);
    await enable(k.s, 20);
  });
  it('can move back as far as the first day whose records are left', async () => {
    for (const d of [28, 18]) await k.shift(`s${d}`, 'T1', at(d, 9), 90000, at(d, 21), 90000, 90000);
    await enable(k.s, 10); await write(k.s, { op: 'disable' }); await clean(23);
    await k.replica('delete from journal_lines; delete from journal_entries');
    await expect(enable(k.s, 24)).rejects.toThrow(`earliest day the books can start is ${dayOf(23).split('-').reverse().join('/')}`);
    await enable(k.s, 23);
  });
});

describe('clean-up leaves what is booked alone, and later corrections still count', () => {
  /** A banking after a closing, with the next shift already there; the shift it names is then deleted. */
  const banked = async () => {
    await enable(k.s, 40); await open(50000);
    await k.shift('a', 'T1', at(38, 9), 50000, at(38, 21), 50000, 50000);
    const { id } = await k.move({ from: 'cash', to: 'bank', amount_sen: 20000, date: dayOf(38), after_shift_id: 'a' });
    await k.shift('b', 'T1', at(28, 9), 30000, at(28, 21), 30000, 30000);
    await k.books('cash'); return id as string;
  };
  it('cancelled after the shift it named was deleted', async () => {
    const id = await banked(); const n = await entries(); await clean(30);
    expect(await books()).toEqual({ cash: 30000, drawer_open: 0 });
    expect(await entries()).toBe(n);
    await k.money({ op: 'move_cancel', id, reason: 'x' });
    expect(await books()).toEqual({ cash: 30000, drawer_open: 20000 });
  });
  it.each(['switched off', 'the plan lapsed'])('the opening cash corrected after a clean-up while %s', async (how) => {
    await k.twoOutlets(); await enable(k.s, 40); await open(50000);
    await k.shift('a', 'T1', at(38, 9), 45000, at(38, 21), 45000, 45000);
    await k.books('cash');
    if (how === 'switched off') await write(k.s, { op: 'disable' });
    else await k.s.db.query('delete from app.books_entitlements');
    await clean(30);
    if (how === 'the plan lapsed') await k.s.db.query('insert into app.books_entitlements (shop_id) values ($1)', [DEFAULT_SHOP]);
    await enable(k.s, 40);
    await k.shift('a2', 'T1', at(6, 9), 45000, at(6, 21), 45000, 45000);
    await k.shift('b', 'T2', at(5, 9), 20000, at(5, 21), 20000, 20000);
    expect((await books()).cash).toBe(65000);
    await open(45000);
    expect((await books()).cash).toBe(65000);
  });
  it('a first difference of nothing, switched off: a corrected opening cash still moves it', async () => {
    await enable(k.s, 40); await open(50000);
    await k.shift('a', 'T1', at(38, 9), 50000, at(38, 21), 50000, 50000);
    await k.books('cash'); await write(k.s, { op: 'disable' }); await clean(30); await enable(k.s, 40);
    await open(45000);
    expect((await books()).cash).toBe(50000);
  });
  it('a shift that stays between deleted ones is compared with the deleted one before it', async () => {
    await enable(k.s, 40); await open(50000);
    await k.shift('a', 'T1', at(38, 9), 50000, at(38, 21), 50000, 50000);
    await k.shift('p', 'T1', at(36, 9), 49000, at(36, 21), 49000, 48000);
    await k.shift('c', 'T1', at(34, 9), 47000, at(34, 21), 47000, 47000);
    await k.shift('d', 'T1', at(10, 9), 46000, at(10, 21), 46000, 46000);
    // A sale dated after the clean-up date names the shift, so it is not deleted.
    await push(k.s.db, k.s.t1, 'sync_push_sale', saleAction('late', { shift_id: 'p', created_at: at(20, 9), payment_method: 'card' }));
    const before = await books(); const n = await entries();
    await clean(30);
    expect((await q(k.s, 'select id from shifts order by id')).map((r: any) => r.id)).toEqual(['d', 'p']);
    expect(await books()).toEqual(before);
    expect(await entries()).toBe(n);
    await clean(5);
    expect(await books()).toEqual(before);
    expect(await entries()).toBe(n);
  });
  it('twice, with the opening cash corrected in between and after', async () => {
    await k.shift('n', 'T1', at(21, 18), 50000, at(20, 2), 50000, 50000);
    await enable(k.s, 20); await open(30000); await k.books('cash');
    await k.shift('d', 'T1', at(15, 9), 50000, at(15, 21), 50000, 47000);
    await clean(17); await open(45000);
    expect((await books()).cash).toBe(47000);
    await k.shift('e', 'T1', at(8, 9), 47000, at(8, 21), 47000, 47000);
    await clean(5); await open(50000);
    expect(await all()).toEqual({ cash: 47000, drawer_open: 3000, opening_difference: -50000 });
    await k.shift('f', 'T1', at(1, 9), 47000, null, null, null);
    expect(await all()).toEqual({ cash: 47000, drawer_open: 3000, opening_difference: -50000 });
  });
});
