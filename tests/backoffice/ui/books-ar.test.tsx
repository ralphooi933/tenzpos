import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ArCustomers } from '../../../src/backoffice/ui/books/ArCustomers';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { invoiceHtml, reminderText, statementHtml, E_INVOICE_NOTICE } from '../../../src/backoffice/services/arDocuments';
import { arCustomer, arInvoice, arOverview, arStatement, parseQty, spread } from '../../../src/backoffice/services/booksAr';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Customers on account', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    await db.query(`update settings set business_name = 'Kedai <Aina>' where shop_id = $1`, [DEFAULT_SHOP]);
  });

  it('is under Bookkeeping, behind the permission, and readable for a lapsed shop', () => {
    const route = ROUTES.find((r) => r.path === '/books/customers')!;
    expect(route).toMatchObject({ permission: 'bookkeeping' });
    expect(route.writes).toBeFalsy();
  });

  it('goes from a new customer to an issued invoice and a payment', async () => {
    const user = userEvent.setup();
    renderBo(<ArCustomers />, deps);
    expect(await screen.findByText('No customers on account yet')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add a customer' }));
    await user.type(screen.getByLabelText('Name of the person or company'), 'Maju <b>');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await user.click(await screen.findByRole('button', { name: 'New invoice' }));
    await user.type(screen.getByLabelText('What was sold'), 'Cakes');
    await user.clear(screen.getByLabelText('How many'));
    await user.type(screen.getByLabelText('How many'), '2');
    await user.type(screen.getByLabelText('Price each, RM'), '12.50');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    await user.click(await screen.findByRole('button', { name: 'Issue invoice' }));
    expect(await screen.findByText('INV-000001: Unpaid')).toBeInTheDocument();
    expect(screen.getByText(E_INVOICE_NOTICE)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Maju/ }));
    await user.click(await screen.findByRole('button', { name: 'Record a payment' }));
    await user.type(screen.getByLabelText('Amount received, RM'), '10');
    expect(screen.getByLabelText(/For INV-000001/)).toHaveValue('10.00');
    await user.click(screen.getByRole('button', { name: 'Save payment' }));
    expect(await screen.findByText('Owes RM 15.00', { exact: false })).toBeInTheDocument();

    // What gets printed: every typed text escaped, and the notice on the invoice.
    const id = (await arOverview(deps)).customers[0]!.id;
    const detail = await arCustomer(deps, id);
    const html = invoiceHtml(await arInvoice(deps, detail.invoices[0]!.id));
    expect(html).toContain('Maju &#60;b&#62;');
    expect(html).toContain('Kedai &#60;Aina&#62;');
    expect(html).not.toContain('<b>');
    expect(html).toContain('not a validated LHDN e-invoice');
    const statement = statementHtml(await arStatement(deps, id, detail.invoices[0]!.issueDate!, detail.invoices[0]!.issueDate!));
    expect(statement).toContain('INV-000001');
    expect(statement).toContain('RCT-000001');
    expect(reminderText('Ali', 'Kedai', detail.invoices)).toContain('INV-000001');
  });

  it('shares money out oldest first and reads quantities', () => {
    expect(spread(150, [{ id: 'b', owedSen: 100, dueDate: '2026-02-01' }, { id: 'a', owedSen: 100, dueDate: '2026-01-01' }]))
      .toEqual([{ invoiceId: 'a', sen: 100 }, { invoiceId: 'b', sen: 50 }]);
    expect([parseQty('1'), parseQty('1.5'), parseQty('0'), parseQty('1.2345'), parseQty('x')]).toEqual([1000, 1500, null, null, null]);
  });
});
