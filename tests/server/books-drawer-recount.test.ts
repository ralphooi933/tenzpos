// A cost named for a till item whose figure is corrected later, to the other way and back. Truth: cash is always the money counted.
import { beforeEach, expect, it } from 'vitest';
import { at, dayOf, enable, setup } from './books-drawer-kit';

const k = setup();
beforeEach(async () => { await k.begin(); });
const see = async () => ({ books: await k.books('cash', 'drawer_open'), items: await k.items(), offered: (await k.drawer()).records.length });
const count = (sen: number) => k.replica(`update shifts set counted_cash_sen = ${sen} where id = 'a'`);

it('a short count becomes an over count, and comes back', async () => {
  await enable(k.s, 20);
  await k.shift('a', 'T1', at(5, 9), 10000, at(5, 21), 10000, 8000);
  await k.expense({ amount_sen: 2000, date: dayOf(5), link: { kind: 'count', id: 'a' } });
  const first = await see(); await count(12000); const over = await see(); await count(8000); const back = await see();
  process.stderr.write(`LINK ${JSON.stringify({ first, over, back })}\n`);
  expect(first.books).toEqual({ cash: 8000, drawer_open: 0 });
  // RM20 over, and RM20 paid out that the till did not see: RM40 more than anybody can explain.
  expect(over.books).toEqual({ cash: 12000, drawer_open: -4000 });
  expect(back.books).toEqual({ cash: 8000, drawer_open: 0 });
});
