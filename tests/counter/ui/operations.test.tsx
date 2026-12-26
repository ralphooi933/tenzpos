import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import * as preorders from '../../../src/counter/services/preorders';
import { createPreorder, STALE_PREORDER } from '../../../src/counter/services/preorders';
import * as shift from '../../../src/counter/services/shift';
import { openShift } from '../../../src/counter/services/shift';
import * as stock from '../../../src/counter/services/stock';
import { stockIn } from '../../../src/counter/services/stock';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, cartOf as poCart, grantManager } from '../helpers';

vi.mock('../../../src/counter/services/preorders', async (orig) => {
  const actual = await orig<typeof import('../../../src/counter/services/preorders')>();
  return { ...actual, setPreorderStatus: vi.fn(actual.setPreorderStatus) };
});
vi.mock('../../../src/counter/services/stock', async (orig) => {
  const actual = await orig<typeof import('../../../src/counter/services/stock')>();
  return { ...actual, stockIn: vi.fn(actual.stockIn) };
});
vi.mock('../../../src/counter/services/shift', async (orig) => {
  const actual = await orig<typeof import('../../../src/counter/services/shift')>();
  return { ...actual, addCashMovement: vi.fn(actual.addCashMovement) };
});

type T = ReturnType<typeof testDeps>;

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

async function setup(before: (deps: T, staffId: string) => Promise<void> = async () => {}) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  await before(deps, aina.id);
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Stock' });
  return { deps, user, staffId: aina.id };
}

type User = Awaited<ReturnType<typeof setup>>['user'];

async function goTo(user: User, tab: string) {
  if (tab === 'Close shift' || tab === 'Cash') {
    // Both live in Settings now.
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: tab === 'Cash' ? 'Cash in / out' : 'Close shift' }));
    await screen.findByRole('heading', { name: tab });
    return;
  }
  await user.click(screen.getByRole('tab', { name: tab }));
  await screen.findByRole('heading', { name: tab });
}

async function pressDigits(user: User, scope: ReturnType<typeof within>, digits: string) {
  for (const d of digits) await user.click(scope.getByRole('button', { name: d }));
}

async function stockRow(name: string) {
  return within(await screen.findByRole('row', { name: `Stock ${name}` }));
}

const preorderArgs = (staffId: string, name: string, requestId: string) => ({
  requestId,
  staffId,
  customerName: name,
  phone: '0123',
  pickupAt: '2026-11-20T16:00:00+08:00',
  notes: '',
  cart: poCart([{ variantId: 'croissant', qty: 1 }], 'card'), payment: { tenderedSen: null },
});

describe('stock screen', () => {
  it('stocks in, disposes and marks down, and the clearance variant reaches the Sell grid', async () => {
    const { user } = await setup();
    await goTo(user, 'Stock');

    await user.click(await screen.findByRole('button', { name: 'Stock in Butter Croissant' }));
    let dlg = within(await screen.findByRole('dialog', { name: 'Stock in' }));
    await user.click(dlg.getByRole('button', { name: 'Baked' }));
    await user.type(dlg.getByLabelText('Quantity'), '40');
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('40');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Stock out Butter Croissant' }));
    dlg = within(await screen.findByRole('dialog', { name: 'Stock out' }));
    await user.type(dlg.getByLabelText('Quantity'), '3');
    expect(dlg.getByRole('button', { name: 'Confirm stock out' })).toBeDisabled();
    await user.click(dlg.getByRole('button', { name: 'Other' }));
    expect(dlg.getByRole('button', { name: 'Confirm stock out' })).toBeDisabled();
    await user.type(dlg.getByLabelText('Other reason'), 'dropped');
    await user.click(dlg.getByRole('button', { name: 'Confirm stock out' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('37');

    await user.click(screen.getByRole('button', { name: 'Mark down Butter Croissant' }));
    dlg = within(await screen.findByRole('dialog', { name: 'Mark down' }));
    await user.type(dlg.getByLabelText('Quantity'), '5');
    await user.click(dlg.getByRole('button', { name: 'Confirm mark down' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('32');
    expect((await stockRow('Butter Croissant (Clearance)')).getByTestId('on-hand')).toHaveTextContent('5');
    expect(screen.queryByRole('button', { name: 'Mark down Chocolate Muffin' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    expect(await screen.findByRole('button', { name: /Butter Croissant \(Clearance\)/ })).toBeInTheDocument();
  });


  it('keeps one requestId per stock dialog open, so a retry cannot write twice', async () => {
    const { user, deps } = await setup();
    vi.mocked(stock.stockIn).mockRejectedValueOnce(new Error('disk hiccup'));
    await goTo(user, 'Stock');
    await user.click(await screen.findByRole('button', { name: 'Stock in Butter Croissant' }));
    let dlg = within(await screen.findByRole('dialog', { name: 'Stock in' }));
    await user.type(dlg.getByLabelText('Quantity'), '4');
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    expect(await dlg.findByText('Something went wrong — please try again')).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('4');
    const calls = vi.mocked(stock.stockIn).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].requestId).toBe(calls[0]![1].requestId);
    expect((await deps.db.stockMovements.toArray())[0]!.requestId).toBe(calls[0]![1].requestId);

    await user.click(screen.getByRole('button', { name: 'Stock in Butter Croissant' }));
    dlg = within(await screen.findByRole('dialog', { name: 'Stock in' }));
    await user.type(dlg.getByLabelText('Quantity'), '1');
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('5');
    expect(calls[2]![1].requestId).not.toBe(calls[0]![1].requestId);
  });

  it('warns when a mark-down takes units reserved for pre-orders, but still allows it', async () => {
    const { user, deps } = await setup(async (d, staffId) => {
      await stockIn(d, { requestId: 'si-1', staffId, variantId: 'croissant', qty: 3, source: 'baked' });
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
    });
    await goTo(user, 'Stock');
    await user.click(await screen.findByRole('button', { name: 'Mark down Butter Croissant' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Mark down' }));
    await user.type(dlg.getByLabelText('Quantity'), '2');
    expect(dlg.queryByText('Some of these are reserved for pre-orders')).not.toBeInTheDocument();
    await user.clear(dlg.getByLabelText('Quantity'));
    await user.type(dlg.getByLabelText('Quantity'), '3');
    expect(dlg.getByText('Some of these are reserved for pre-orders')).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Confirm mark down' }));
    await expect.poll(async () => (await stockRow('Butter Croissant')).getByTestId('on-hand').textContent).toBe('0');
    expect((await deps.db.stockMovements.toArray()).filter((m) => m.type === 'markdown_out')).toHaveLength(1);
  });
  it('shows Low, and a red Negative badge when reservations exceed stock', async () => {
    const { user } = await setup(async (d, staffId) => {
      await stockIn(d, { requestId: 'si-1', staffId, variantId: 'muffin', qty: 3, source: 'baked' });
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
    });
    await goTo(user, 'Stock');
    expect(await (await stockRow('Chocolate Muffin')).findByText('Low')).toBeInTheDocument();
    const neg = await (await stockRow('Butter Croissant')).findByText('Negative');
    expect(neg.className).toMatch(/danger/);
  });

  it('asks for a supplier name and unit cost on supplier stock in', async () => {
    const { user, deps } = await setup();
    await goTo(user, 'Stock');
    await user.click(await screen.findByRole('button', { name: 'Stock in Chocolate Muffin' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Stock in' }));
    await user.click(dlg.getByRole('button', { name: 'Supplier' }));
    await user.type(dlg.getByLabelText('Quantity'), '10');
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    expect(await dlg.findByRole('alert')).toHaveTextContent(/supplier name/i);
    await user.type(dlg.getByLabelText('Supplier name'), 'Kedai Roti');
    await pressDigits(user, dlg, '180');
    await user.click(dlg.getByRole('button', { name: 'Add stock' }));
    await expect.poll(async () => (await stockRow('Chocolate Muffin')).getByTestId('on-hand').textContent).toBe('10');
    const mv = (await deps.db.stockMovements.toArray()).find((m) => m.type === 'supplier_in')!;
    expect(mv.unitCostSen).toBe(180);
    expect(mv.supplierName).toBe('Kedai Roti');
  });
});

describe('pickups screen', () => {
  it('shows a refresh message when the pre-order changed elsewhere', async () => {
    const { user } = await setup(async (d, staffId) => {
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
    });
    vi.mocked(preorders.setPreorderStatus).mockRejectedValueOnce(new ValidationError(STALE_PREORDER));
    await goTo(user, 'Pickups');
    const row = within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' }));
    await user.click(row.getByRole('button', { name: 'Item ready' }));
    expect(await screen.findByText('This order was changed elsewhere — refresh')).toBeInTheDocument();
    expect(row.getByTestId('payment')).toHaveTextContent('Paid');
  });

  it('cancels with a reason and the owner PIN, and rejects a non-owner PIN', async () => {
    const { user, deps } = await setup(async (d, staffId) => {
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
      await d.db.staff.update(staffId, { roleId: undefined }); // a plain cashier: her PIN approves nothing
    });
    await goTo(user, 'Pickups');
    const row = within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' }));
    await user.click(row.getByRole('button', { name: 'Cancel' }));
    const reason = within(await screen.findByRole('dialog', { name: 'Cancel pre-order' }));
    expect(reason.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await user.type(reason.getByLabelText('Reason'), 'customer changed mind');
    await user.click(reason.getByRole('button', { name: 'Continue' }));

    let pin = within(await screen.findByRole('dialog', { name: 'Manager PIN required' }));
    await pressDigits(user, pin, '222222');
    expect(await screen.findByText('Manager PIN needed')).toBeInTheDocument();
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('open');

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    pin = within(await screen.findByRole('dialog', { name: 'Manager PIN required' }));
    await pressDigits(user, pin, '111111');
    await screen.findByText('No pickups on this day');
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('cancelled');
  });

  it('says to wait when the owner PIN is locked', async () => {
    const { user, deps } = await setup(async (d, staffId) => {
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
    });
    await deps.db.meta.put({ key: 'pinLockUntil', value: '2026-11-20T01:05:00.000Z' });
    await goTo(user, 'Pickups');
    const row = within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' }));
    await user.click(row.getByRole('button', { name: 'Cancel' }));
    const reason = within(await screen.findByRole('dialog', { name: 'Cancel pre-order' }));
    await user.type(reason.getByLabelText('Reason'), 'customer changed mind');
    await user.click(reason.getByRole('button', { name: 'Continue' }));
    await pressDigits(user, within(await screen.findByRole('dialog', { name: 'Manager PIN required' })), '111111');
    expect(await screen.findByText('Too many tries — wait 5 minutes')).toBeInTheDocument();
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('open');
  });
});

describe('cash and close shift', () => {
  async function closeWith(user: User, digits: string) {
    await goTo(user, 'Close shift');
    await pressDigits(user, within(await screen.findByTestId('number-pad')), digits);
    await user.click(screen.getByRole('button', { name: 'Close shift' }));
    const confirm = within(await screen.findByRole('dialog', { name: 'Close the shift?' }));
    await user.click(confirm.getByRole('button', { name: 'Close shift' }));
  }

  it('cash in shows in the drawer, and closing with counted = expected shows RM 0.00 then locks', async () => {
    const { user, deps } = await setup();
    await goTo(user, 'Cash');
    expect(await screen.findByTestId('expected-cash')).toHaveTextContent('RM 100.00');
    await user.click(screen.getByRole('button', { name: 'Cash in' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Cash in' }));
    expect(dlg.getByRole('button', { name: 'Save cash in' })).toBeDisabled();
    await pressDigits(user, dlg, '2000');
    await user.type(dlg.getByLabelText('Reason'), 'float top-up');
    await user.click(dlg.getByRole('button', { name: 'Save cash in' }));
    expect(await screen.findByText('float top-up')).toBeInTheDocument();
    await expect.poll(() => screen.getByTestId('expected-cash').textContent).toContain('RM 120.00');

    await goTo(user, 'Close shift');
    expect(await screen.findByTestId('breakdown-float')).toHaveTextContent('RM 100.00');
    expect(screen.getByTestId('breakdown-cash-in')).toHaveTextContent('RM 20.00');
    expect(screen.getByTestId('breakdown-expected')).toHaveTextContent('RM 120.00');
    const expectedSen = 10000 + 2000;
    await closeWith(user, String(expectedSen));

    const done = within(await screen.findByRole('dialog', { name: 'Shift closed' }));
    expect(done.getByTestId('result-difference')).toHaveTextContent('RM 0.00');
    expect(done.getByTestId('result-expected')).toHaveTextContent('RM 120.00');
    expect(done.getByTestId('result-counted')).toHaveTextContent('RM 120.00');
    await user.click(done.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Enter your PIN')).toBeInTheDocument();
    expect((await deps.db.shifts.toArray())[0]!.closedAt).not.toBeNull();
  });


  it('keeps one requestId per cash dialog open, so a retry cannot record twice', async () => {
    const { user, deps } = await setup();
    vi.mocked(shift.addCashMovement).mockRejectedValueOnce(new Error('disk hiccup'));
    await goTo(user, 'Cash');
    await user.click(screen.getByRole('button', { name: 'Cash out' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Cash out' }));
    await pressDigits(user, dlg, '500');
    await user.type(dlg.getByLabelText('Reason'), 'ice');
    await user.click(dlg.getByRole('button', { name: 'Save cash out' }));
    expect(await dlg.findByText('Something went wrong — please try again')).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Save cash out' }));
    expect(await screen.findByText('ice')).toBeInTheDocument();
    const calls = vi.mocked(shift.addCashMovement).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![5]).toBe(calls[0]![5]);
    expect((await deps.db.cashMovements.toArray()).map((m) => m.requestId)).toEqual([calls[0]![5]]);
  });
  it('blocks a cash out bigger than the drawer cash', async () => {
    const { user } = await setup();
    await goTo(user, 'Cash');
    await user.click(screen.getByRole('button', { name: 'Cash out' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Cash out' }));
    expect(dlg.getByTestId('drawer-cash')).toHaveTextContent('RM 100.00');
    await pressDigits(user, dlg, '10001');
    await user.type(dlg.getByLabelText('Reason'), 'ice');
    expect(dlg.getByText('Not enough cash in the drawer (RM 100.00)')).toBeInTheDocument();
    expect(dlg.getByRole('button', { name: 'Save cash out' })).toBeDisabled();
  });

  it('takes a PIN to close over unpaid tables, even from someone who may', async () => {
    const { user, deps } = await setup(async (d, staffId) => {
      await d.db.openOrders.put({
        id: 'o1', tableId: 't', deviceId: 'T1', openedBy: staffId, createdAt: new Date().toISOString(),
        version: 1, status: 'open', lines: [], voids: [], paid: {},
      });
    });
    await goTo(user, 'Close shift');
    await pressDigits(user, within(await screen.findByTestId('number-pad')), '10000');
    await user.click(screen.getByRole('button', { name: 'Close shift' }));
    const ask = within(await screen.findByRole('dialog', { name: 'Unpaid tables: ask a manager to close anyway' }));
    await pressDigits(user, ask, '111111');
    const confirm = within(await screen.findByRole('dialog', { name: 'Close the shift?' }));
    await user.click(confirm.getByRole('button', { name: 'Close shift' }));
    await screen.findByRole('dialog', { name: 'Shift closed' });
    expect((await deps.db.shifts.toArray())[0]!.closedAt).not.toBeNull();
  });

  it('shows a short drawer as a negative difference in red', async () => {
    const { user } = await setup();
    await closeWith(user, '9570');
    const diff = await screen.findByTestId('result-difference');
    expect(diff).toHaveTextContent('-RM 4.30');
    expect(diff.className).toMatch(/danger/);
  });
});

describe('form input labels', () => {
  it('gives pre-order, pickup-cancel, stock and cash inputs accessible names', async () => {
    const { user } = await setup(async (d, staffId) => {
      await createPreorder(d, preorderArgs(staffId, 'Siti', 'r1'));
    });
    await goTo(user, 'Stock');
    await user.click(await screen.findByRole('button', { name: 'Stock in Butter Croissant' }));
    let dlg = within(await screen.findByRole('dialog', { name: 'Stock in' }));
    expect(dlg.getByRole('spinbutton', { name: 'Quantity' })).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Supplier' }));
    expect(dlg.getByRole('textbox', { name: 'Supplier name' })).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Close' }));

    await goTo(user, 'Sell');
    await user.click(screen.getByRole('button', { name: 'Collect later' }));
    dlg = within(await screen.findByRole('dialog', { name: 'Collect' }));
    await user.click(dlg.getByRole('button', { name: 'Later' }));
    for (const n of ['Customer name', 'Phone', 'Pickup date', 'Pickup time', 'Notes']) {
      expect(dlg.getByLabelText(n)).toBeInTheDocument();
    }
    expect(dlg.getByRole('textbox', { name: 'Customer name' })).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Close' }));

    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' })).getByRole('button', { name: 'Cancel' }));
    const c = within(await screen.findByRole('dialog', { name: 'Cancel pre-order' }));
    expect(c.getByRole('textbox', { name: 'Reason' })).toBeInTheDocument();
    await user.click(c.getByRole('button', { name: 'Close' }));

    await goTo(user, 'Cash');
    await user.click(screen.getByRole('button', { name: 'Cash out' }));
    const cash = within(await screen.findByRole('dialog', { name: 'Cash out' }));
    expect(cash.getByRole('textbox', { name: 'Reason' })).toBeInTheDocument();
  });
});
