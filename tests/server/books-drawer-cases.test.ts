// One drawer per outlet, in the cases that are easy to get wrong: a shift over the start day, clean-up, moved and shared tablets.
import { beforeEach, describe, expect, it } from 'vitest';
import { at, dayOf, DEFAULT_SHOP, enable, push, q, setup, write } from './books-drawer-kit';
import { saleAction, purgeProof } from './fixtures';
import { as } from './harness';

const k = setup();
beforeEach(async () => { await k.begin(); });
const open = (cash: number) => write(k.s, { op: 'opening', amounts: { cash } });
const suggest = async () => (await push(k.s.db, k.s.owner, 'bo_books', { op: 'opening' }) as any);
const sale = (id: string, shift: string, when: string) => {
  const a: any = saleAction(id, { shift_id: shift, device_id: 'T1', created_at: when, receipt_no: `T1-9${id.replace(/\D/g, '').padStart(5, '0')}` });
  for (const l of [...a.lines, ...a.movements]) { l.device_id = 'T1'; if (l.created_at) l.created_at = when; }
  return push(k.s.db, k.s.t1, 'sync_push_sale', a);
};

/** The owner says this tablet uses the other one's drawer. */
const share = (dev: string, other: string) => as(k.s.db, k.s.owner, (tx) => tx.query(`select bo_set_device_drawer('${dev}', '${other}')`));

describe('one outlet, a shift running over midnight into the first day', () => {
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
  it('the opening cash the software itself suggests', async () => {
    await night(); await enable(k.s, 20);
    await next();
    const o = await suggest();
    await open(o.suggest.cash);
    const b = await k.books('cash', 'drawer_open');
    expect({ suggest: o.suggest.cash, warned: (await suggest()).firstShift !== null, ...b }).toEqual({ suggest: 50000, warned: false, cash: 10000, drawer_open: 0 });
  });
  it('opening cash never typed', async () => {
    await night(); await enable(k.s, 20); await next();
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
  });
  it('control, the same drawer with the shift closed before midnight', async () => {
    await k.shift('n', 'T1', at(21, 18), 10000, null, null, null);
    await k.cash('c1', 'n', 'T1', 'cash_in', 40000, at(21, 22));
    await k.shift('n', 'T1', at(21, 18), 10000, at(21, 23), 50000, 50000, 1);
    await enable(k.s, 20);
    await k.shift('d', 'T1', at(20, 18), 10000, at(20, 23), 10000, 10000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
  });
  it('two outlets, both running over the start', async () => {
    await k.twoOutlets();
    await night();
    await k.shift('t', 'T2', at(21, 18), 30000, at(20, 1), 30000, 30000);
    await enable(k.s, 20);
    await k.shift('t2', 'T2', at(19, 18), 30000, at(19, 23), 30000, 30000);
    expect((await k.books('cash')).cash).toBe(80000);
  });
});

describe('after closing and the start', () => {
  it('a cost named after a closing, then the books switched on from the next day', async () => {
    await k.shift('a', 'T1', at(6, 9), 50000, at(6, 21), 50000, 50000);
    await enable(k.s, 5); await write(k.s, { op: 'disable' });
    await k.replica('delete from journal_lines; delete from journal_entries; delete from books_settings');
    await k.expense({ amount_sen: 8000, date: dayOf(5), after_shift_id: 'a' }).catch(() => undefined);
    await enable(k.s, 5); await open(50000);
    await k.shift('b', 'T1', at(5, 12), 42000, at(5, 21), 42000, 42000);
    expect((await k.books('cash')).cash).toBe(42000);
  });
});

/** The real call of the History screen. */
const clean = async (days: number) => {
  await k.s.db.exec(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0) on conflict do nothing`);
  await push(k.s.db, k.s.owner, 'bo_delete_history', purgeProof({ request_id: crypto.randomUUID(), staff_id: 'own1', before_date: dayOf(days), confirm: `DELETE HISTORY BEFORE ${dayOf(days)}` }));
};
describe('history clean-up', () => {
  it('the typed opening cash corrected after the clean-up', async () => {
    await k.shift('d2', 'T1', at(6, 9), 45000, at(6, 21), 45000, 45000);
    await enable(k.s, 5); await open(50000);
    await k.shift('j', 'T1', at(4, 9), 45000, at(4, 21), 45000, 45000);
    await k.books('cash'); await clean(5);
    await open(45000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 45000, drawer_open: 0 });
  });
  it('done in the first days of the books, before the first shift inside them', async () => {
    await k.shift('d1', 'T1', at(10, 9), 50000, at(10, 21), 50000, 50000);
    await k.shift('d2', 'T1', at(6, 9), 50000, at(6, 21), 50000, 50000);
    await enable(k.s, 5); await open(50000);
    await clean(5); // the shop has been shut since the books started
    await k.shift('j', 'T1', at(4, 9), 50000, at(4, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
  });
  it('with the first shift inside already booked', async () => {
    await k.shift('d2', 'T1', at(6, 9), 50000, at(6, 21), 50000, 50000);
    await enable(k.s, 5); await open(50000);
    await k.shift('j', 'T1', at(4, 9), 50000, at(4, 21), 50000, 50000);
    await k.books('cash');
    await k.s.db.query(`select app.books_before_cleanup($1, $2)`, [DEFAULT_SHOP, dayOf(5)]);
    await k.replica(`delete from shifts where id = 'd2'`);
    await k.shift('j2', 'T1', at(3, 9), 50000, at(3, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
  });
  it('a new outlet opens after a clean-up (its float is new money)', async () => {
    await k.twoOutlets();
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    await k.shift('a2', 'T1', at(8, 9), 50000, at(8, 21), 50000, 50000);
    await k.books('cash');
    await k.s.db.query(`select app.books_before_cleanup($1, $2)`, [DEFAULT_SHOP, dayOf(10)]);
    await k.replica(`delete from shifts where id = 'a'`);
    await k.shift('b', 'T2', at(3, 9), 20000, at(3, 21), 20000, 20000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 70000, drawer_open: -20000 });
  });
});

describe('outlets', () => {
  it('a tablet moved to another outlet: its old drawer stays there, its next float is that outlet\'s', async () => {
    await k.twoOutlets();
    await enable(k.s, 20); await open(80000);
    await k.shift('a', 'T1', at(10, 9), 50000, at(10, 21), 50000, 50000);
    await k.shift('b', 'T2', at(10, 9), 30000, at(10, 21), 30000, 30000);
    await k.replica(`insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
      select shop_id, 'T1', id, '${at(9, 1)}', '${at(9, 1)}' from outlets where code = 'TWO'`);
    await share('T1', 'T2'); // one till in that outlet: the two tablets use its drawer
    await k.shift('c', 'T1', at(8, 9), 30000, at(8, 21), 30000, 30000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
    expect(await k.items()).toHaveLength(2); // the first two floats
  });
  it('two tills used offline at once in one outlet, one drawer', async () => {
    await share('T2', 'T1');
    await enable(k.s, 20); await open(10000);
    await k.shift('a', 'T1', at(10, 9), 10000, at(10, 22), 10000, 10000);
    await k.shift('b', 'T2', at(10, 12), 10000, at(10, 14), 10000, 10000);
    await k.shift('c', 'T1', at(9, 9), 10000, at(9, 22), 10000, 10000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 10000, drawer_open: 0 });
  });
  it('a shop whose second outlet is switched off: its first float is still only an opening difference', async () => {
    await k.twoOutlets();
    await k.replica(`update outlets set active = false where code = 'TWO'`);
    await enable(k.s, 20); await open(50000);
    await k.shift('a', 'T1', at(5, 9), 45000, at(5, 21), 45000, 45000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 45000, drawer_open: 0 });
  });
});

describe('locked months', () => {
  it('opening cash corrected after the first month is locked; the first float follows', async () => {
    await enable(k.s, 70); await open(50000);
    await k.shift('a', 'T1', at(68, 9), 45000, at(68, 21), 45000, 45000);
    await k.books('cash');
    await write(k.s, { op: 'lock', month: `${dayOf(68).slice(0, 7)}-01`, reason: 'x' });
    await k.shift('a', 'T1', at(68, 9), 45000, at(68, 21), 45000, 44000, 1);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 44000, drawer_open: 1000 });
    await open(45000).catch((e) => expect(String(e)).toMatch(/lock/));
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 44000, drawer_open: 1000 });
  });
});

describe('"I did not give it back"', () => {
  it('twice, after a locked month, and with a till', async () => {
    await enable(k.s, 5); await open(10000);
    await k.shift('a', 'T1', at(4, 9), 10000, at(4, 21), 10000, 10000);
    const c = await k.customer();
    const { id } = await k.ar({ op: 'receipt', customer_id: c, request_id: crypto.randomUUID(), method: 'cash', allocations: [], date: dayOf(8), amount_sen: 5000 });
    await k.ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', handed_back: true });
    expect(await k.books('drawer_open', 'opening_difference')).toEqual({ drawer_open: -5000, opening_difference: -5000 });
    for (let i = 0; i < 2; i += 1) await k.ar({ op: 'receipt_not_returned', receipt_id: id });
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 10000, drawer_open: 0, opening_difference: -10000 });
    await expect(k.ar({ op: 'receipt_not_returned', receipt_id: crypto.randomUUID() })).rejects.toThrow(/no such cancelled/);
    expect(await q(k.s, 'select 1 from books_links')).toEqual([]);
  });
});
void sale;
