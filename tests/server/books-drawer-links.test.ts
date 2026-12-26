// Undoing a cancelled payment, links, rights, limits, locked months and clean-up of old history.
import { beforeEach, describe, expect, it } from 'vitest';
import { at, dayOf, DEFAULT_SHOP, enable, q, randomUUID, rid, setup, write } from './books-drawer-kit';
import { limit, manager } from './books-ap-kit';
const k = setup();
beforeEach(async () => { await k.begin(); });
const pays = (c: string, o = {}) => k.ar({ op: 'receipt', ...rid(), customer_id: c, date: dayOf(5), method: 'cash', amount_sen: 5000, allocations: [], ...o });
const cancel = (id: string, o = {}) => k.ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', ...o });

describe('old finding 15: taking back a cancelled payment', () => {
  it('inside the books: cancelled by mistake, entered again; the count corrected in between', async () => {
    await enable(k.s, 20);
    const c = await k.customer();
    await k.shift('a', 'T1', at(5, 9), 0, at(5, 21), 0, 8000);
    const p = await pays(c, { link: { kind: 'count', id: 'a' } });
    expect(await k.books('cash', 'drawer_open', 'customer_advances')).toEqual({ cash: 8000, drawer_open: -3000, customer_advances: -5000 });
    await cancel(p.id);
    await k.shift('a', 'T1', at(5, 9), 0, at(5, 21), 0, 5000, 1);
    expect(await k.books('cash', 'drawer_open', 'suspense')).toEqual({ cash: 5000, drawer_open: -5000, suspense: 0 });
    await pays(c, { link: { kind: 'count', id: 'a' } });
    expect(await k.books('cash', 'drawer_open', 'customer_advances', 'suspense')).toEqual({ cash: 5000, drawer_open: 0, customer_advances: -5000, suspense: 0 });
    expect(await k.items()).toEqual([]);
  });
  it('F15b: the same in a locked month: the correction goes to the first open day', async () => {
    await enable(k.s, 45);
    const c = await k.customer();
    const p = await pays(c, { date: dayOf(60) });
    await cancel(p.id, { handed_back: true });
    await k.books();
    await write(k.s, { op: 'lock', month: `${dayOf(45).slice(0, 7)}-01`, reason: 'x' });
    await k.ar({ op: 'receipt_not_returned', receipt_id: p.id });
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 0, drawer_open: 0, opening_difference: 0 });
  });
  it('F15: from before the start, "Yes, I gave it back" pressed by mistake, then the payment entered again', async () => {
    await enable(k.s, 10);
    const c = await k.customer();
    const p = await pays(c, { date: dayOf(15) });
    await cancel(p.id, { handed_back: true });
    const m = await manager(k.s); await limit(k.s, m, ['bookkeeping']);
    // "I did not give it back": the same rights as cancelling it.
    await expect(k.ar({ op: 'receipt_not_returned', receipt_id: p.id }, m)).rejects.toThrow(/owner or the accountant/);
    await k.ar({ op: 'receipt_not_returned', receipt_id: p.id });
    await k.ar({ op: 'receipt_not_returned', receipt_id: p.id });
    await pays(c, { date: dayOf(15) });
    // Nothing left the drawer and the customer has the same credit as before.
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 0, drawer_open: 0, opening_difference: 0 });
  });
});

describe('links', () => {
  it('are harmless when either side goes, and never change a figure', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(5, 9), 0, null, null, null);
    await k.cash('m', 'a', 'T1', 'cash_out', 3000, at(5, 12));
    const e = await k.expense({ date: dayOf(5), link: { kind: 'cash', id: 'm' } });
    const was = await k.books('cash', 'drawer_open');
    await k.replica(`delete from cash_movements where id = 'm'`);
    expect(await k.books('cash', 'drawer_open')).toEqual(was);
    expect(await k.items()).toEqual([]); // read from the books
    await k.money({ op: 'expense_cancel', id: e.id, reason: 'x' });
    expect(await k.items()).toEqual([['cash', 'm', -3000, 3000]]);
  });
  it('pressing "leave it" several times takes no more than there is', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(5, 9), 0, null, null, null);
    await k.cash('m', 'a', 'T1', 'cash_out', 3000, at(5, 12));
    for (let i = 0; i < 3; i += 1) await k.money({ op: 'link', record_kind: 'left', link: { kind: 'cash', id: 'm' } });
    expect(await q(k.s, 'select sen::int as sen from books_links')).toEqual([{ sen: 3000 }]);
  });
  it.each([[{ op: 'link' }], [{ op: 'link', record_kind: 'left', link: [] }], [{ op: 'link', record_kind: 'x', record_id: randomUUID(), link: { kind: 'cash', id: 'm' } }],
    [{ op: 'link', record_kind: 'expense', record_id: 'zz', link: { kind: 'cash', id: 'm' } }], [{ op: 'link', record_kind: 'left', link: { kind: {}, id: ['a'] } }],
    [{ op: 'unlink', id: "x' or 1=1" }], [{ op: 'expense_add', ...rid(), date: dayOf(1), amount_sen: 1, category: 'other', paid_from: 'drawer', after_shift_id: 'a'.repeat(200) }],
    [{ op: 'expense_add', ...rid(), date: dayOf(1), amount_sen: 1, category: 'other', paid_from: 'drawer', after_shift_id: { a: 1 } }]])('bad payload %# is refused politely', async (p) => {
    await enable(k.s, 20);
    await expect(k.money(p as any)).rejects.toThrow(/rejected:/);
  });
});

describe('rights and other shops', () => {
  it('another shop\'s shift, movement, record and link are out of reach by every route', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(5, 9), 0, at(5, 21), 0, 9000);
    await k.cash('m', 'a', 'T1', 'cash_out', 3000, at(5, 12));
    const e = await k.expense({ date: dayOf(5) });
    await k.money({ op: 'link', record_kind: 'left', link: { kind: 'cash', id: 'm' } });
    const l = (await q(k.s, 'select id from books_links'))[0].id;
    await k.shift('mine', 'T1', at(3, 9), 0, null, null, null);
    await k.cash('mm', 'mine', 'T1', 'cash_out', 100, at(3, 12));
    const other = randomUUID();
    await k.replica(`insert into shops (id, name) values ('${other}', 'O'); update shifts set shop_id = '${other}' where id = 'a'; update cash_movements set shop_id = '${other}' where id = 'm';
      update expenses set shop_id = '${other}'; update books_links set shop_id = '${other}'; update journal_entries set shop_id = '${other}'; update journal_lines set shop_id = '${other}'`);
    for (const o of [{ op: 'expense_add', paid_from: 'drawer', category: 'other' }, { op: 'move_add', from: 'cash', to: 'bank' }, { op: 'move_add', from: 'cash', to: 'cash' }, { op: 'move_add', from: 'petty', to: 'cash' }]) {
      await expect(k.money({ ...o, ...rid(), date: dayOf(1), amount_sen: 100, after_shift_id: 'a' })).rejects.toThrow(/has been closed/);
    }
    await expect(pays(await k.customer(), { after_shift_id: 'a' })).rejects.toThrow(/has been closed/);
    await expect(k.asset({ op: 'asset_add', ...rid(), name: 'M', category: 'equipment', bought_date: dayOf(1), cost_sen: 100, residual_sen: 0, life_months: 12, paid_from: 'cash', after_shift_id: 'a' })).rejects.toThrow(/has been closed/);
    await expect(k.money({ op: 'link', record_kind: 'left', link: { kind: 'cash', id: 'm' } })).rejects.toThrow(/not there/);
    await expect(k.money({ op: 'link', record_kind: 'left', link: { kind: 'count', id: 'a' } })).rejects.toThrow(/not there/);
    await expect(k.money({ op: 'link', record_kind: 'expense', record_id: e.id, link: { kind: 'cash', id: 'mm' } })).rejects.toThrow(/did not go/);
    await k.money({ op: 'unlink', id: l });
    expect(await q(k.s, 'select id from books_links')).toHaveLength(1);
    // Written past the functions, the trigger refuses it too.
    await expect(k.s.db.query(`insert into books_links (shop_id, record_kind, item_kind, is_out, movement_id, sen) values ('${DEFAULT_SHOP}', 'left', 'cash', true, 'm', 1)`)).rejects.toThrow(/another shop/);
  });
  it('the links table is closed to every API role', async () => {
    expect(await q(k.s, `select r, p from unnest(array['anon','authenticated','service_role']) r, unnest(array['select','insert','update','delete']) p where has_table_privilege(r, 'books_links', p)`)).toEqual([]);
    expect(await q(k.s, `select relrowsecurity from pg_class where relname = 'books_links'`)).toEqual([{ relrowsecurity: true }]);
  });
  it('a manager without bookkeeping, a tablet and a lapsed plan cannot write links', async () => {
    await enable(k.s, 20);
    const m = await manager(k.s); await limit(k.s, m, ['reports']);
    for (const u of [m, k.s.t1]) for (const p of [{ op: 'unlink', id: randomUUID() }, { op: 'link', record_kind: 'left', link: { kind: 'cash', id: 'm' } }]) await expect(k.money(p, u)).rejects.toThrow();
    await k.s.db.query('delete from app.books_entitlements');
    await expect(k.money({ op: 'unlink', id: randomUUID() })).rejects.toThrow(/plan/);
  });
});

describe('locked months and clean-up', () => {
  it('a count corrected in a locked month goes to the first open day, cash right on both sides', async () => {
    await enable(k.s, 60);
    await k.shift('a', 'T1', at(60, 9), 0, at(60, 21), 0, 9000);
    await k.shift('b', 'T1', at(1, 9), 9000, at(1, 21), 9000, 9000);
    await k.books();
    await write(k.s, { op: 'lock', month: `${dayOf(60).slice(0, 7)}-01`, reason: 'x' });
    await k.shift('a', 'T1', at(60, 9), 0, at(60, 21), 0, 7000, 1);
    expect(await k.books('cash')).toEqual({ cash: 9000 });
    await k.expense({ date: dayOf(60), amount_sen: 1000, after_shift_id: 'a' });
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 9000, drawer_open: -10000 });
    expect((await q(k.s, 'select 1 from journal_entries where late')).length).toBeGreaterThan(0);
  });
  it('clean-up of old history with two outlets: nothing moves', async () => {
    await k.twoOutlets();
    await enable(k.s, 70);
    await write(k.s, { op: 'opening', amounts: { cash: 80000 } });
    await k.shift('a', 'T1', at(60, 9), 50000, at(60, 21), 50000, 50000);
    await k.shift('b', 'T2', at(50, 9), 30000, at(50, 21), 30000, 30000);
    await k.shift('c', 'T1', at(5, 9), 50000, at(5, 21), 50000, 50000);
    await k.shift('d', 'T2', at(5, 9), 30000, at(5, 21), 30000, 30000);
    const was = await k.books('cash', 'drawer_open', 'opening_difference');
    expect(was).toEqual({ cash: 80000, drawer_open: 0, opening_difference: -80000 });
    await k.s.db.query(`select app.books_before_cleanup($1, $2)`, [DEFAULT_SHOP, dayOf(30)]);
    await k.replica(`delete from shifts where id in ('a', 'b')`);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual(was);
  });
  it('clean-up of old history: cash stays, and later corrections still work', async () => {
    await enable(k.s, 70);
    await k.shift('a', 'T1', at(60, 9), 0, at(60, 21), 0, 9000);
    await k.shift('b', 'T1', at(5, 9), 4000, at(5, 21), 4000, 4000);
    await k.shift('c', 'T1', at(3, 9), 3000, at(3, 21), 3000, 3000);
    await k.books();
    await k.s.db.query(`select app.books_before_cleanup($1, $2)`, [DEFAULT_SHOP, dayOf(30)]);
    await k.replica(`delete from shifts where id = 'a'`);
    expect(await k.books('cash')).toEqual({ cash: 3000 });
    await k.shift('b', 'T1', at(5, 9), 4000, at(5, 21), 4000, 3500, 1);
    expect(await k.books('cash')).toEqual({ cash: 3000 });
  });
});
