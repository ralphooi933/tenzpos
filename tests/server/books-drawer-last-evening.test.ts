// The last day of an event (or the evening before the next opening), with no later shift to put anything right: the owner
// accepts what the form has chosen and answers "before or after that count?" truthfully.
import { beforeEach, expect, it } from 'vitest';
import { at, dayOf, enable, postAll, setup, write } from './books-drawer-kit';
import { cost, formSees, ownerSays } from './books-drawer-owner';

const k = setup();
beforeEach(async () => { await k.begin(); await enable(k.s, 20); await write(k.s, { op: 'opening', amounts: { cash: 50000 } }); });
const books = () => k.books('cash', 'drawer_open');

it('two helpers paid RM80 each, typed at the till as one cash-out of RM160', async () => {
  await k.shift('a', 'T1', at(1, 9), 50000, null, null, null);
  await k.cash('m', 'a', 'T1', 'cash_out', 16000, at(1, 15));
  await k.shift('a', 'T1', at(1, 9), 50000, at(1, 21), 34000, 34000, 1); await postAll(k.s);
  expect((await formSees(k, 'out', 8000, dayOf(1))).ask.map((s) => s.id)).toEqual(['a']);
  await cost(k, 8000, 1); await cost(k, 8000, 1);
  expect(await books()).toEqual({ cash: 34000, drawer_open: 0 });
});
it('RM50 taken at the till, the receipt says RM48.50', async () => {
  await k.shift('a', 'T1', at(1, 9), 50000, null, null, null);
  await k.cash('m', 'a', 'T1', 'cash_out', 5000, at(1, 15));
  await k.shift('a', 'T1', at(1, 9), 50000, at(1, 21), 45000, 45000, 1); await postAll(k.s);
  await cost(k, 4850, 1);
  expect(await books()).toEqual({ cash: 45000, drawer_open: 150 });
});
it('RM300 of the first day banked before opening on the last day, written down that evening', async () => {
  await k.shift('a', 'T1', at(2, 9), 50000, at(2, 21), 50000, 50000);
  await k.shift('b', 'T1', at(1, 9), 20000, at(1, 21), 20000, 40000); await postAll(k.s); // RM200 of sales, as an over count
  const d = await ownerSays(k, 'out', 30000, dayOf(1), () => false);
  await k.move({ from: 'cash', to: 'bank', amount_sen: 30000, date: dayOf(1), ...d });
  expect(await books()).toEqual({ cash: 40000, drawer_open: -20000 });
});
it('paid during the day and not typed at the till: the count short by the same is chosen, by more they are asked', async () => {
  await k.shift('a', 'T1', at(5, 9), 50000, at(5, 21), 50000, 42000); await postAll(k.s);
  expect(await cost(k, 8000, 5)).toEqual({ link: { kind: 'count', id: 'a' } });
  expect(await books()).toEqual({ cash: 42000, drawer_open: 0 });
  await k.shift('b', 'T1', at(4, 9), 42000, at(4, 21), 42000, 30000);
  expect((await formSees(k, 'out', 8000, dayOf(4))).ask.map((s) => s.id)).toEqual(['b']);
  expect(await cost(k, 8000, 4)).toEqual({}); expect(await cost(k, 4000, 4)).toEqual({});
  expect(await books()).toEqual({ cash: 30000, drawer_open: 0 });
  // Taken after the closing the same evening.
  await k.shift('c', 'T1', at(3, 9), 30000, at(3, 21), 30000, 30000);
  expect(await cost(k, 5000, 3, true)).toEqual({ after_shift_id: 'c' });
  expect(await books()).toEqual({ cash: 25000, drawer_open: 0 });
  await k.shift('d', 'T1', at(2, 9), 25000, at(2, 21), 25000, 25000);
  expect(await books()).toEqual({ cash: 25000, drawer_open: 0 }); expect(await k.items()).toHaveLength(1);
});
it.each([0, 200])('the count %i sen short, then the owner takes what was counted home', async (short) => {
  await k.shift('a', 'T1', at(1, 9), 50000, at(1, 21), 50000, 50000 - short); await postAll(k.s);
  const d = await ownerSays(k, 'out', 50000 - short, dayOf(1), () => true);
  await k.move({ from: 'cash', to: 'owner', amount_sen: 50000 - short, date: dayOf(1), ...d });
  expect(await books()).toEqual({ cash: 0, drawer_open: short });
});
it('two outlets closed the same week: both are asked about, one stopped longer ago is not', async () => {
  await k.twoOutlets();
  await k.shift('old', 'T2', at(12, 9), 30000, at(12, 21), 30000, 30000);
  await k.shift('a', 'T1', at(2, 9), 50000, at(2, 21), 50000, 50000);
  expect((await formSees(k, 'out', 3000, dayOf(1))).ask.map((s) => s.id)).toEqual(['a']);
  await k.shift('b', 'T2', at(1, 9), 30000, at(1, 21), 30000, 30000); await postAll(k.s);
  expect((await formSees(k, 'out', 3000, dayOf(1))).ask.map((s) => s.id)).toEqual(['b', 'a']);
  // The other drawer's money, taken after its count.
  const d = await ownerSays(k, 'out', 3000, dayOf(1), (id) => id === 'a');
  await k.expense({ amount_sen: 3000, date: dayOf(1), ...d });
  // The second drawer held RM300 more than the typed opening cash, which is drawer money not explained yet.
  expect(await books()).toEqual({ cash: 77000, drawer_open: -30000 });
});
it('asks nothing while a shift is open', async () => {
  await k.shift('a', 'T1', at(2, 9), 50000, at(2, 21), 50000, 50000);
  await k.shift('b', 'T1', at(1, 9), 50000, null, null, null); await postAll(k.s);
  expect(await formSees(k, 'out', 3000, dayOf(1))).toEqual({ found: undefined, ask: [] });
});
