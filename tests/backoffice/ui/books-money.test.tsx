import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BankCheckScreen } from '../../../src/backoffice/ui/books/BankCheck';
import { CashBookScreen } from '../../../src/backoffice/ui/books/CashBook';
import { DrawerCash } from '../../../src/backoffice/ui/books/DrawerCash';
import { Expenses } from '../../../src/backoffice/ui/books/Expenses';
import { MoneyPots } from '../../../src/backoffice/ui/books/MoneyPots';
import { BOOKS_AREAS } from '../../../src/backoffice/ui/books/areas';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { enableBooks, updateBooks } from '../../../src/backoffice/services/books';
import { addBankAccount, moneyOverview } from '../../../src/backoffice/services/moneyBooks';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('bank, cash and expense screens', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    await enableBooks(deps, '2026-11-01', 1);
  });

  it('are under Bookkeeping, behind the permission, and Event profit is under Event', () => {
    const paths = ['/books/expenses', '/books/drawer', '/books/money', '/books/bank-check', '/books/cashbook'];
    for (const path of [...paths, '/event/profit']) expect(ROUTES.find((r) => r.path === path)).toMatchObject({ permission: 'bookkeeping' });
    expect(BOOKS_AREAS.flatMap((a) => a.screens.map((s) => s.path))).toEqual(expect.arrayContaining(paths));
    expect(NAV.find((n) => n.label === 'Event')).toMatchObject({ children: expect.arrayContaining(['/event/profit']) });
  });

  it('records an expense, then cancels it with a reason', async () => {
    const user = userEvent.setup();
    renderBo(<Expenses />, deps);
    await user.selectOptions(await screen.findByLabelText('What was it for?'), 'rent');
    await user.type(screen.getByLabelText('Amount (RM)'), '900');
    const form = screen.getByRole('button', { name: 'Save expense' }).closest('form')!;
    await user.click(within(form).getByRole('button', { name: 'My own money' }));
    await user.dblClick(screen.getByRole('button', { name: 'Save expense' }));
    expect(await screen.findByText('Total RM 900.00')).toBeInTheDocument();
    expect((await db.query('select 1 from expenses')).rows).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Cancel it' }));
    await user.type(screen.getByLabelText('Why?'), 'twice');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel it' }));
    expect(await screen.findByText('Cancelled: twice')).toBeInTheDocument();
  });

  it('sorts cash taken from the drawer in one press', async () => {
    const user = userEvent.setup();
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('sh1', 'T1', '2026-11-01T01:00:00Z', 'staff-owner', 0)`);
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
      values ('m1', 'T1', 'sh1', 'cash_out', 700, 'to bank', 'staff-owner', '2026-11-03T04:00:00Z')`);
    await updateBooks(deps);
    renderBo(<DrawerCash />, deps);
    await user.click(await screen.findByRole('button', { name: 'Put in the bank' }));
    expect(await screen.findByText('Nothing to explain.')).toBeInTheDocument();
    await updateBooks(deps);
    expect((await moneyOverview(deps)).pots).toMatchObject({ unexplainedSen: 0, mainBankSen: 700 });
  });

  it('adds a bank account, uploads a statement with a preview, and checks it', async () => {
    const user = userEvent.setup();
    renderBo(<MoneyPots />, deps);
    await user.type(await screen.findByLabelText('Account name'), 'Maybank');
    await user.type(screen.getByLabelText(/Account number/), '1234 5678 9012');
    await user.click(screen.getByRole('button', { name: 'Add bank account' }));
    expect(await screen.findByText(/Maybank \(\*\*\*\* 9012\).*customers/)).toBeInTheDocument();
    cleanup();

    renderBo(<BankCheckScreen />, deps);
    const file = new File(['Date,Description,Debit,Credit,Balance\n03/11/2026,SERVICE CHARGE,1.00,,99.00\n'], 'nov.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('Date,Description,Debit,Credit,Balance\n03/11/2026,SERVICE CHARGE,1.00,,99.00\n').buffer });
    await user.upload(await screen.findByLabelText('Statement file (CSV)'), file);
    expect(await screen.findByRole('table', { name: 'Preview' })).toHaveTextContent('SERVICE CHARGE');
    await user.click(screen.getByRole('button', { name: 'Upload 1 lines' }));
    expect(await screen.findByText('1 lines added.')).toBeInTheDocument();
  });

  it('shows the cash book with the balance after each line', async () => {
    await addBankAccount(deps, 'r', 'Bank', '', '');
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('sh1', 'T1', '2026-11-01T01:00:00Z', 'staff-owner', 10000)`);
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
      values ('m1', 'T1', 'sh1', 'cash_in', 700, 'change', 'staff-owner', now())`);
    await updateBooks(deps);
    renderBo(<CashBookScreen />, deps);
    expect(await screen.findByText('Cash in: change')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled();
  });
});
