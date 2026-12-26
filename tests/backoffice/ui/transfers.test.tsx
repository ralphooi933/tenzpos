import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Transfers } from '../../../src/backoffice/ui/screens/Transfers';
import { StockTakes } from '../../../src/backoffice/ui/screens/StockTakes';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { buildStocktakeWorkbook, loadStocktake } from '../../../src/backoffice/services/stocktake';
import { buildTransferWorkbook, listTransfers, loadTransferExport } from '../../../src/backoffice/services/transfers';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('transfers and stock-takes back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  const onHand = async (outlet: string, v: string) =>
    Number((await db.query<{ n: string }>(`select coalesce(sum(qty), 0) as n from stock_movements where outlet_id = $1 and variant_id = $2`, [outlet, v])).rows[0]!.n);
  let A: string;
  const addMall = async () =>
    (await deps.gw.rpc<{ id: string }>('bo_save_outlet', { p: { name: 'Mall branch', code: 'MALL' } })).id;

  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1'), ('i2', 'Flour', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values
        ('va', 'A-1', 'i1', 'c1', 'Whole', 450, 200, 'unit'),
        ('vk', 'K-1', 'i2', 'c1', 'Bread flour', 900, 1250, 'kg');
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id)
        select 'm1', 'T1', 'va', 'adjustment', 10, now(), 'x', id from outlets where is_default;
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id)
        select 'm2', 'T1', 'vk', 'adjustment', 5000, now(), 'x', id from outlets where is_default;`);
    A = (await db.query<{ id: string }>(`select id from outlets where is_default`)).rows[0]!.id;
  });

  it('routes: transfers are for a multi-outlet shop only; stock-takes are for every shop', () => {
    expect(ROUTES.find((r) => r.path === '/stock/transfers')).toMatchObject({ writes: true, permission: 'stock', multiOutlet: true });
    expect(ROUTES.find((r) => r.path === '/stock/takes')).toMatchObject({ writes: true, permission: 'stock' });
    expect(ROUTES.find((r) => r.path === '/stock/takes')?.multiOutlet).toBeUndefined();
    expect(JSON.stringify(NAV)).toContain('/stock/transfers');
  });

  it('a single-outlet shop sees no transfers', async () => {
    renderBo(<Transfers />, deps);
    expect(await screen.findByText(/appear once your shop has a second outlet/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ New transfer' })).toBeNull();
  });

  it('transfer flow: draft, send (needs confirmation when short of stock), receive less, shortage on the document', async () => {
    const B = await addMall();
    const user = userEvent.setup();
    renderBo(<Transfers />, deps);
    await screen.findByText('No transfers match.');
    await user.click(screen.getByRole('button', { name: '+ New transfer' }));
    await user.click(await screen.findByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Loaf - Whole' }));
    await user.type(screen.getByLabelText('Quantity of Loaf - Whole'), '12');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('heading', { name: 'TR-0001' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Confirm to send anyway/);
    expect(await onHand(A, 'va')).toBe(10);
    await user.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(await screen.findByText(/in transit: they are not counted/)).toBeInTheDocument();
    expect(await onHand(A, 'va')).toBe(-2);
    await user.click(screen.getByRole('button', { name: 'Receive' }));
    const input = await screen.findByLabelText('Arrived: Loaf - Whole (A-1)');
    await user.clear(input);
    await user.type(input, '9');
    expect(screen.getByText(/Short: Loaf - Whole \(A-1\) 3/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm received' }));
    expect(await screen.findByText('Shortage written off: RM 6.00')).toBeInTheDocument();
    expect(await onHand(B, 'va')).toBe(9 );
    const [t] = await listTransfers(deps);
    const wb = await buildTransferWorkbook(await loadTransferExport(deps, [t!], (id) => id));
    expect(wb.byteLength).toBeGreaterThan(100);
  });

  it('receiving nothing at all asks first, because it writes the whole load off', async () => {
    const B = await addMall();
    const user = userEvent.setup();
    renderBo(<Transfers />, deps);
    await screen.findByText('No transfers match.');
    await user.click(screen.getByRole('button', { name: '+ New transfer' }));
    await user.click(await screen.findByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Loaf - Whole' }));
    await user.type(screen.getByLabelText('Quantity of Loaf - Whole'), '4');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByRole('heading', { name: 'TR-0001' });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Receive' }));
    const input = await screen.findByLabelText('Arrived: Loaf - Whole (A-1)');
    await user.clear(input);
    await user.type(input, '0');
    await user.click(screen.getByRole('button', { name: 'Confirm received' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/written off/);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((await listTransfers(deps))[0]!.status).toBe('sent');
    await user.click(screen.getByRole('button', { name: 'Confirm received' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Shortage written off: RM 8.00')).toBeInTheDocument();
    expect(await onHand(B, 'va')).toBe(0);
  });

  it('receiving more than was sent is refused on the screen; cancelling a sent transfer returns the goods', async () => {
    await addMall();
    const user = userEvent.setup();
    renderBo(<Transfers />, deps);
    await screen.findByText('No transfers match.');
    await user.click(screen.getByRole('button', { name: '+ New transfer' }));
    await user.click(await screen.findByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Flour - Bread flour' }));
    await user.type(screen.getByLabelText('Quantity of Flour - Bread flour'), '2kg');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByRole('heading', { name: 'TR-0001' });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Receive' }));
    const input = await screen.findByLabelText('Arrived: Flour - Bread flour (K-1)');
    await user.clear(input);
    await user.type(input, '3kg');
    await user.click(screen.getByRole('button', { name: 'Confirm received' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/more than was sent/);
    await user.click(screen.getByRole('button', { name: 'Cancel and return the goods' }));
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(await onHand(A, 'vk')).toBe(5000);
  });

  it('a cancel retried after a lost reply carries the same request id and is not shown as an error', async () => {
    await addMall();
    const ids: string[] = [];
    let lost = true;
    const gw = Object.create(deps.gw) as typeof deps.gw;
    gw.rpc = (async (fn: string, args: unknown) => {
      const r = await deps.gw.rpc(fn, args as never);
      if (fn === 'bo_transfer_cancel') {
        ids.push((args as { p: { request_id: string } }).p.request_id);
        if (lost) {
          lost = false;
          throw new Error('network lost the reply');
        }
      }
      return r;
    }) as typeof deps.gw.rpc;
    const user = userEvent.setup();
    renderBo(<Transfers />, { ...deps, gw });
    await screen.findByText('No transfers match.');
    await user.click(screen.getByRole('button', { name: '+ New transfer' }));
    await user.click(await screen.findByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Flour - Bread flour' }));
    await user.type(screen.getByLabelText('Quantity of Flour - Bread flour'), '2kg');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByRole('heading', { name: 'TR-0001' });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel and return the goods' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/lost the reply/);
    await user.click(screen.getByRole('button', { name: 'Cancel and return the goods' }));
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(screen.queryByText(/already cancelled/i)).toBeNull();
    expect(await onHand(A, 'vk')).toBe(5000);
  });

  it('stock-take flow: count part-way, review, confirm and post; an uncounted line is left alone', async () => {
    const user = userEvent.setup();
    renderBo(<StockTakes />, deps);
    await screen.findByText('No stock-takes yet.');
    await user.click(screen.getByRole('button', { name: '+ New stock-take' }));
    await user.click(await screen.findByRole('button', { name: 'Create count sheet' }));
    expect(await screen.findByRole('heading', { name: 'ST-0001' })).toBeInTheDocument();
    await user.type(await screen.findByLabelText('Counted: Loaf - Whole (A-1)'), '8');
    await user.click(screen.getByRole('button', { name: 'Save counts' }));
    expect(await screen.findByText(/1 of 2 items counted/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review and post' }));
    const review = await screen.findByLabelText('Review the stock-take');
    expect(within(review).getByText(/1 items were not counted/)).toBeInTheDocument();
    expect(within(review).getByText('-RM 4.00', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Post stock-take' })).toBeDisabled();
    await user.click(screen.getByLabelText(/I confirm this variance/));
    await user.click(screen.getByRole('button', { name: 'Post stock-take' }));
    expect(await screen.findByText(/Posted: 1 adjustments/)).toBeInTheDocument();
    expect(await onHand(A, 'va')).toBe(8);
    expect(await onHand(A, 'vk')).toBe(5000);
    expect(screen.queryByLabelText('Counted: Loaf - Whole (A-1)')).toBeNull();
  });

  it('a blind count hides the system quantity; the workbook leaves it out too', async () => {
    const user = userEvent.setup();
    renderBo(<StockTakes />, deps);
    await screen.findByText('No stock-takes yet.');
    await user.click(screen.getByRole('button', { name: '+ New stock-take' }));
    await user.click(await screen.findByLabelText(/Blind count/));
    await user.click(screen.getByRole('button', { name: 'Create count sheet' }));
    await screen.findByRole('heading', { name: 'ST-0001' });
    expect(screen.queryByRole('columnheader', { name: 'System' })).toBeNull();
    const id = (await db.query<{ id: string }>(`select id from stock_takes`)).rows[0]!.id;
    const d = await loadStocktake(deps, id);
    expect(d.hidden).toBe(true);
    expect(d.lines.every((l) => l.expectedQty === null)).toBe(true);
    expect((await buildStocktakeWorkbook(d)).byteLength).toBeGreaterThan(100);
    await user.click(screen.getByRole('button', { name: 'Print count sheet' }));
    const sheet = await screen.findByLabelText('Printable count sheet');
    expect(within(sheet).queryByText('System')).toBeNull();
  });
});
