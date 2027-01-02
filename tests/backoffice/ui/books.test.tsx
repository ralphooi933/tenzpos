import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BooksAccounts } from '../../../src/backoffice/ui/books/BooksAccounts';
import { BooksCheck } from '../../../src/backoffice/ui/books/BooksCheck';
import { BooksMonths, monthsSince } from '../../../src/backoffice/ui/books/BooksMonths';
import { BooksOpening } from '../../../src/backoffice/ui/books/BooksOpening';
import { BooksOverview } from '../../../src/backoffice/ui/books/BooksOverview';
import { BOOKS_AREAS } from '../../../src/backoffice/ui/books/areas';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { booksStatus, enableBooks, updateBooks } from '../../../src/backoffice/services/books';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('Bookkeeping screens', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    resetFixtureSeq();
    await db.query(`insert into categories (id, name) values ('c1', 'Bread')`);
    await db.query(`insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1')`);
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v1', 'L1', 'i1', 'c1', 'Whole', 1200, 500)`);
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('sh1', 'T1', '2026-11-01T01:00:00Z', 'staff-owner', 10000)`);
    await seedSale(db, { id: 's1', at: '2026-11-03T04:00:00Z', lines: [{ netSen: 1200 }] });
  });

  const started = async () => {
    await enableBooks(deps, '2026-11-01', 1);
    await updateBooks(deps);
  };

  it('sit under a Bookkeeping menu, behind the permission, and stay readable for a lapsed shop', () => {
    const paths = ['/books', '/books/check', '/books/accounts', '/books/months', '/books/opening'];
    for (const path of paths) {
      const route = ROUTES.find((r) => r.path === path)!;
      expect(route).toMatchObject({ permission: 'bookkeeping' });
      expect(route.writes).toBeFalsy();
    }
    const inMenu = BOOKS_AREAS.flatMap((a) => a.screens.map((s) => s.path));
    for (const path of paths) expect(['/books', ...inMenu]).toContain(path);
    expect(NAV.find((n) => n.label === 'Bookkeeping')).toMatchObject({ children: ['/books', ...BOOKS_AREAS.map((a) => a.path), '/einvoice'] });
    expect(new Set(ROUTES.map((r) => r.path)).size).toBe(ROUTES.length);
    for (const a of BOOKS_AREAS) expect(ROUTES.find((r) => r.path === a.path)).toMatchObject({ permission: 'bookkeeping' });
  });

  it('starts from the overview and fills in the books', async () => {
    const user = userEvent.setup();
    const { container } = renderBo(<BooksOverview />, deps);
    const date = await screen.findByLabelText('Record from');
    await user.clear(date);
    await user.type(date, '2026-11-01');
    await user.click(screen.getByRole('button', { name: 'Start bookkeeping' }));
    expect(await screen.findByText('Bookkeeping is on.')).toBeInTheDocument();
    // The dashboard: the key figures, the chart's table, what was spent, and what is still to do.
    const figures = await screen.findByRole('region', { name: 'Key figures' });
    expect(figures).toHaveTextContent('Cash in the shop');
    expect(await screen.findByRole('link', { name: /Enter your opening balances/ })).toHaveAttribute('href', '#/books/opening');
    expect(await screen.findByRole('region', { name: 'Where your money is' })).toHaveTextContent('Stock');
    expect(await screen.findByRole('region', { name: 'Earned and spent' })).toBeInTheDocument();
    expect((await booksStatus(deps)).money!.cashSen).toBeGreaterThan(0);
    expect(container.textContent!.toLowerCase()).not.toContain('compliant');
    expect(container.textContent).not.toMatch(/debit|credit note/i);
  });

  it('shows the check line by line, differences included', async () => {
    await started();
    const user = userEvent.setup();
    renderBo(<BooksCheck />, deps);
    const from = await screen.findByLabelText('From');
    await user.clear(from);
    await user.type(from, '2026-11-01');
    const row = (await screen.findByText('Sales after discounts and refunds, without SST')).closest('tr')!;
    // Till reports and books both say RM 12.00, so the difference is nothing.
    expect([...row.querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['RM 12.00', 'RM 12.00', 'RM 0.00']);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('saves opening balances and says what the difference is', async () => {
    await started();
    const user = userEvent.setup();
    renderBo(<BooksOpening />, deps);
    const bank = await screen.findByLabelText('Money in the business bank account');
    await user.clear(bank);
    await user.type(bank, '100');
    await user.click(screen.getByRole('button', { name: 'Save opening balances' }));
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
    expect((await booksStatus(deps)).openingDone).toBe(true);
  });

  it('hides debits and credits until Accountant view is on', async () => {
    await started();
    const user = userEvent.setup();
    const { container } = renderBo(<BooksAccounts />, deps);
    expect(await screen.findByRole('button', { name: 'Sales' })).toBeInTheDocument();
    expect(container.textContent).not.toContain('Trial balance');
    expect(screen.queryByText('Debit')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sales' }));
    expect(await screen.findByText(/cannot be renamed or removed/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('Accountant view'));
    expect(await screen.findByText('Trial balance')).toBeInTheDocument();
    expect(await screen.findByText('Journal entry')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Name'), 'Stall fees');
    await user.click(screen.getByRole('button', { name: 'Add account' }));
    expect(await screen.findAllByText(/Stall fees/)).not.toHaveLength(0);
  });

  it('lists the months and locks a finished one with a reason', async () => {
    expect(monthsSince('2026-11-15', '2027-01-02')).toEqual(['2027-01-01', '2026-12-01', '2026-11-01']);
    await started();
    const user = userEvent.setup();
    renderBo(<BooksMonths />, deps);
    await user.click(await screen.findByRole('button', { name: 'Lock November 2026' }));
    await user.type(screen.getByLabelText('Why lock it (a short note)'), 'checked');
    await user.click(screen.getByRole('button', { name: 'Lock month' }));
    expect(await screen.findByRole('button', { name: 'Unlock November 2026' })).toBeInTheDocument();
  });
});
