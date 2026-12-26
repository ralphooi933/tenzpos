// What the owner reads about opening cash and drawer money to explain.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { BooksOpening } from '../../../src/backoffice/ui/books/BooksOpening';
import { DrawerCash } from '../../../src/backoffice/ui/books/DrawerCash';
import { enableBooks, saveOpening } from '../../../src/backoffice/services/books';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => { cleanup(); localStorage.clear(); });
let db: PGlite; let deps: BoDeps;
const server = sharedServer();
const day = (ago: number) => new Date(Date.now() + 8 * 3_600_000 - ago * 86_400_000).toISOString().slice(0, 10);
const shift = (id: string, ago: number, o: { two?: boolean; open?: boolean; float?: number; expected?: number; counted?: number } = {}) =>
  db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, outlet_id)
    select $1, $2, $3::timestamptz, 'staff-owner', $4::int, $5::timestamptz, $6, $7::int, $8::int, id from outlets where shop_id = $9 and (code = 'TWO') = $10`,
  [id, o.two ? 'T2' : 'T1', `${day(ago)}T01:00:00Z`, o.float ?? 50000, o.open ? null : `${day(ago)}T10:00:00Z`, o.open ? null : 'staff-owner', o.open ? null : o.counted ?? 50000, o.open ? null : o.expected ?? 50000, DEFAULT_SHOP, !!o.two]);
beforeEach(async () => {
  db = server();
  deps = { ...(await bootOwner(db)).deps, newId: () => randomUUID() };
  await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
});
const two = () => db.query(`insert into outlets (shop_id, name, code, created_at) values ($1, 'Pasar', 'TWO', '2000-01-01')`, [DEFAULT_SHOP]);
describe('the opening balances screen', () => {
  it('money paid between the start and the first shift is named, not left out of the sum', async () => {
    await enableBooks(deps, day(10), 1);
    await saveOpening(deps, { cash: 50000 });
    await deps.gw.rpc('bo_money_write', { p: { op: 'expense_add', request_id: randomUUID(), date: day(8), amount_sen: 10000, category: 'other', paid_from: 'drawer' } });
    await shift('a', 5, { float: 30000, counted: 30000, expected: 30000 });
    renderBo(<BooksOpening />, deps);
    const text = (await screen.findByText(/You typed/)).textContent;
    process.stderr.write(`W1: ${text}\n`);
    // 500 typed, 300 in the till, "it should be 400": the RM100 paid in between has to be said, or the sum looks wrong.
    expect(text).toMatch(/RM 100.00/);
  });
  it('the words of the page to explain, for a first shift with two outlets', async () => {
    await two(); await enableBooks(deps, day(10), 1);
    await saveOpening(deps, { cash: 80000 });
    await shift('a', 5);
    renderBo(<DrawerCash />, deps);
    await screen.findByText(/first shift since the books started/);
    process.stderr.write(`W2: ${document.body.textContent}\n`);
  });
});
