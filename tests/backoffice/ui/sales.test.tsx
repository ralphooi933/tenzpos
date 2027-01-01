import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Sales } from '../../../src/backoffice/ui/screens/Sales';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

afterEach(cleanup);

const noon = (d: string) => `${d}T04:00:00Z`;

describe('Sales screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    const boot = await bootOwner(db);
    deps = boot.deps;
    await db.exec(`update settings set business_name = 'Roti Kita'`);
    await seedSale(db, { id: 'a', at: noon('2026-11-20'), receiptNo: 'T1-000101', lines: [{ itemName: 'Croissant', variantName: 'Plain', qty: 2, netSen: 900 }] });
    await seedSale(db, { id: 'b', at: noon('2026-11-20'), receiptNo: 'T1-000102', method: 'card', lines: [{ itemName: 'Loaf', variantName: 'Whole' }] });
    await seedRefund(db, { id: 'r1', saleId: 'b', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: boot.staffId, reason: 'stale', method: 'card' });
  });

  const rowFor = (receipt: string) => screen.getByRole('row', { name: new RegExp(receipt) });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/sales')?.label).toBe('Receipts');
  });

  it('lists sales and filters as the owner types', async () => {
    const user = userEvent.setup();
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000101/ });
    expect(screen.getByRole('row', { name: /T1-000102/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Search sales'), 'croi');
    await waitFor(() => expect(screen.queryByRole('row', { name: /T1-000102/ })).toBeNull());
    expect(screen.getByRole('row', { name: /T1-000101/ })).toBeInTheDocument();
  });

  it('shows a Refunded badge on a refunded sale and expands to its refund lines', async () => {
    const user = userEvent.setup();
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000102/ });
    expect(within(rowFor('T1-000102')).getByText('Refunded RM 4.50')).toBeInTheDocument();
    expect(within(rowFor('T1-000101')).queryByText(/Refunded/)).toBeNull();
    await user.click(within(rowFor('T1-000102')).getByRole('button', { name: 'Details T1-000102' }));
    const detail = await screen.findByRole('region', { name: 'Sale T1-000102' });
    expect(within(detail).getByText(/stale/)).toBeInTheDocument();
    // The line appears once under Items and once under the refund that took it back.
    expect(within(detail).getAllByText(/1 x Loaf Whole/)).toHaveLength(2);
    // The receipt preview is the counter's receipt for this sale.
    expect(within(detail).getByLabelText('Receipt').textContent).toContain('Receipt: T1-000102');
  });

  it('shows only refunded sales when asked', async () => {
    const user = userEvent.setup();
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000101/ });
    await user.click(screen.getByLabelText('Refunded only'));
    await waitFor(() => expect(screen.queryByRole('row', { name: /T1-000101/ })).toBeNull());
    expect(screen.getByRole('row', { name: /T1-000102/ })).toBeInTheDocument();
  });

  it('filters by method', async () => {
    const user = userEvent.setup();
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000101/ });
    await user.selectOptions(screen.getByLabelText('Payment method'), 'card');
    await waitFor(() => expect(screen.queryByRole('row', { name: /T1-000101/ })).toBeNull());
    expect(screen.getByRole('row', { name: /T1-000102/ })).toBeInTheDocument();
  });

  it('says so when nothing matches', async () => {
    const user = userEvent.setup();
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000101/ });
    await user.type(screen.getByLabelText('Search sales'), 'zzz');
    expect(await screen.findByText('No sales match.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Search sales'));
  });

  it('loads more when there are more than a page', async () => {
    const user = userEvent.setup();
    for (let i = 0; i < 52; i += 1) await seedSale(db, { id: `x${i}`, at: noon('2026-11-22'), receiptNo: `T1-9${String(i).padStart(5, '0')}` });
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-900051/ });
    expect(screen.queryByRole('row', { name: /T1-000101/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('row', { name: /T1-000101/ });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
  it('marks a flagged sale, explains it in the detail, and filters to the flagged ones', async () => {
    const user = userEvent.setup();
    await db.exec(`select set_config('app.sale_review', 'on', false); update sales set review_flags = '{price_differs,payment_type_inactive}' where id = 'a'; select set_config('app.sale_review', 'off', false);`);
    renderBo(<Sales />, deps);
    await screen.findByRole('row', { name: /T1-000101/ });
    expect(within(rowFor('T1-000101')).getByText('Needs review')).toBeInTheDocument();
    expect(within(rowFor('T1-000102')).queryByText('Needs review')).toBeNull();
    await user.click(within(rowFor('T1-000101')).getByRole('button', { name: 'Details T1-000101' }));
    const detail = await screen.findByRole('region', { name: 'Sale T1-000101' });
    expect(within(detail).getByRole('note').textContent).toMatch(/Price differs from the catalog; Payment type was switched off/);
    await user.selectOptions(screen.getByLabelText('Status'), 'flagged');
    await waitFor(() => expect(screen.queryByRole('row', { name: /T1-000102/ })).toBeNull());
    expect(screen.getAllByRole('row', { name: /T1-000101/ }).length).toBeGreaterThan(0);
  });
});
