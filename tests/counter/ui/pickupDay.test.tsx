import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Settings } from '../../../src/counter/db/schema';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder, pickupDay } from '../../../src/counter/services/preorders';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { cartOf, testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

type T = ReturnType<typeof testDeps>;

// Today is Fri 2026-11-20 09:00 MYT.
async function setup(
  before: (deps: T, staffId: string) => Promise<void> = async () => {},
  settingsPatch: Partial<Settings> = {},
) {
  const deps = testDeps();
  await seedDemo(deps);
  if (Object.keys(settingsPatch).length > 0) await deps.db.settings.update('settings', settingsPatch);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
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

const goTo = async (user: ReturnType<typeof userEvent.setup>, tab: string) => {
  await user.click(screen.getByRole('tab', { name: tab }));
  await screen.findByRole('heading', { name: tab });
};

const mk = (
  d: T,
  staffId: string,
  name: string,
  pickupAt: string,
  lines: Array<{ variantId: string; qty: number }>,
  later: boolean,
  phone = '012-111',
) =>
  createPreorder(d, {
    requestId: `r-${name}`,
    staffId,
    customerName: name,
    phone,
    pickupAt,
    notes: '',
    cart: cartOf(lines, later ? null : 'card'),
    payment: later ? 'later' : { tenderedSen: null },
  });

describe('Pickups day list', () => {
  it('defaults to the next working day when nothing is due today, and totals match pickupDay', async () => {
    const { deps, user } = await setup(
      async (d, s) => {
        await mk(d, s, 'Siti', '2026-11-22T10:00:00+08:00', [{ variantId: 'croissant', qty: 3 }, { variantId: 'cake6', qty: 1 }], false);
        await mk(d, s, 'Raj', '2026-11-22T15:00:00+08:00', [{ variantId: 'croissant', qty: 2 }], true);
      },
      { holidays: ['2026-11-21'] }, // the 21st is closed, so the next working day after today is the 22nd
    );
    await goTo(user, 'Pickups');
    const next = await screen.findByRole('button', { name: /Next working day/ });
    // The button is there before the day is read from the tablet.
    await waitFor(() => expect(next).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByLabelText('Pickup day')).toHaveValue('2026-11-22');

    const expected = await pickupDay(deps, '2026-11-22');
    const totals = within(await screen.findByRole('table', { name: 'To have ready' }));
    expect(totals.getAllByRole('row')).toHaveLength(1 + expected.skuTotals.length);
    for (const t of expected.skuTotals) {
      const row = within(totals.getByRole('row', { name: new RegExp(t.itemName) }));
      expect(row.getByRole('cell', { name: String(t.qty) })).toBeInTheDocument();
    }
    expect(within(totals.getByRole('row', { name: /Butter Croissant/ })).getByRole('cell', { name: '5' })).toBeInTheDocument();
  });

  it('defaults to Today when there are pickups today, and shows Paid or Not paid with the amount', async () => {
    const { user } = await setup(async (d, s) => {
      await mk(d, s, 'Siti', '2026-11-20T16:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], false);
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'cake6', qty: 1 }], true);
    });
    await goTo(user, 'Pickups');
    const today = await screen.findByRole('button', { name: 'Today' });
    await waitFor(() => expect(today).toHaveAttribute('aria-pressed', 'true'));
    const paid = within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' }));
    expect(paid.getByTestId('payment')).toHaveTextContent(/^Paid$/);
    const unpaid = within(screen.getByRole('listitem', { name: 'Pre-order for Raj' }));
    expect(unpaid.getByTestId('payment')).toHaveTextContent('Not paid RM 68.00');
    expect(paid.queryByRole('button', { name: 'Collect & pay' })).not.toBeInTheDocument();
    expect(paid.getByRole('button', { name: 'Item collected' })).toBeInTheDocument();
    expect(unpaid.queryByRole('button', { name: 'Item collected' })).not.toBeInTheDocument();
  });

  it('can look at any other day', async () => {
    const { user } = await setup(async (d, s) => {
      await mk(d, s, 'Later Lee', '2026-11-30T10:00:00+08:00', [{ variantId: 'muffin', qty: 2 }], true);
    });
    await goTo(user, 'Pickups');
    const day = await screen.findByLabelText('Pickup day');
    // Typing before the default day is filled in would be overwritten by it.
    await waitFor(() => expect(day).toHaveValue('2026-11-21'));
    await user.clear(day);
    await user.type(day, '2026-11-30');
    expect(await screen.findByRole('listitem', { name: 'Pre-order for Later Lee' })).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'To have ready' })).getByRole('cell', { name: '2' })).toBeInTheDocument();
  });

  it('Item ready and Item collected move a paid order along', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Siti', '2026-11-20T16:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], false);
    });
    await goTo(user, 'Pickups');
    const row = within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' }));
    await user.click(row.getByRole('button', { name: 'Item ready' }));
    await within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' })).findByText('Ready');
    await user.click(screen.getByRole('button', { name: 'Item collected' }));
    await screen.findByText('No pickups on this day');
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('collected');
  });

  it('Collect & pay on an unpaid card opens Payment at the frozen total and ends with Collected', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'cake6', qty: 1 }], true);
      await d.db.variants.update('cake6', { priceSen: 9900 }); // the catalog moved on after the order was taken
    });
    await goTo(user, 'Pickups');
    const row = within(await screen.findByRole('listitem', { name: 'Pre-order for Raj' }));
    await user.click(row.getByRole('button', { name: 'Collect & pay' }));
    const pay = within(await screen.findByRole('dialog', { name: 'Collect & pay' }));
    expect(pay.getByTestId('payment-total')).toHaveTextContent('RM 68.00');
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Collect & pay' }));
    const receipt = within(await screen.findByRole('dialog', { name: 'Receipt' }));
    expect(receipt.getByTestId('receipt').textContent).not.toContain('Collect:');
    await user.click(receipt.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Collected — Raj')).toHaveAttribute('role', 'status');
    const [order] = await deps.db.preorders.toArray();
    expect(order).toMatchObject({ status: 'collected', frozenLines: null });
    expect((await deps.db.sales.toArray())[0]).toMatchObject({ source: 'preorder', preorderId: order!.id });
    expect((await deps.db.sales.toArray())[0]!.summary.totalSen).toBe(6800);
  });

  it('Collect & pay can apply a voucher to the frozen total', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'cake6', qty: 1 }], true);
    });
    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Raj' })).getByRole('button', { name: 'Collect & pay' }));
    const pay = within(await screen.findByRole('dialog', { name: 'Collect & pay' }));
    expect(pay.getByTestId('payment-total')).toHaveTextContent('RM 68.00');
    await user.type(pay.getByLabelText('Voucher code'), 'RM5OFF');
    await user.click(pay.getByRole('button', { name: 'Apply' }));
    expect(pay.getByTestId('payment-total')).toHaveTextContent('RM 63.00');
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Collect & pay' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    const sale = (await deps.db.sales.toArray())[0]!;
    expect(sale.summary.totalSen).toBe(6300);
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('collected');
  });

  it('Collect & pay can apply a manual discount with a reason', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'cake6', qty: 1 }], true);
    });
    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Raj' })).getByRole('button', { name: 'Collect & pay' }));
    const pay = within(await screen.findByRole('dialog', { name: 'Collect & pay' }));
    await user.click(pay.getByRole('button', { name: 'Discount sale' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Discount sale' }));
    await user.click(dlg.getByRole('button', { name: '%' }));
    await user.type(dlg.getByLabelText('Percent'), '10');
    await user.type(dlg.getByLabelText('Reason'), 'regular customer');
    await user.click(dlg.getByRole('button', { name: 'Save' }));
    // The signed-in cashier may not discount: a manager (here the owner) allows it.
    const ask = within(await screen.findByRole('dialog', { name: /Ask a manager/ }));
    for (const k of '111111') await user.click(ask.getByRole('button', { name: k }));
    await waitFor(() => expect(pay.getByTestId('payment-total')).toHaveTextContent('RM 61.20'));
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Collect & pay' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    expect((await deps.db.sales.toArray())[0]!.summary.totalSen).toBe(6120);
  });

  it('lists upcoming orders after today by date, and tapping a date shows that day', async () => {
    const { user } = await setup(async (d, s) => {
      await mk(d, s, 'Today Tim', '2026-11-20T16:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], false);
      await mk(d, s, 'Ann', '2026-11-22T10:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], true);
      await mk(d, s, 'Bob', '2026-11-25T11:00:00+08:00', [{ variantId: 'muffin', qty: 2 }], false);
    });
    await goTo(user, 'Pickups');
    const up = within(await screen.findByRole('region', { name: 'Upcoming' }));
    expect(up.queryByText(/Today Tim/)).not.toBeInTheDocument();
    expect(up.getByText(/Ann/)).toBeInTheDocument();
    expect(up.getByText(/Bob/)).toBeInTheDocument();
    await user.click(up.getByRole('button', { name: /25\/11\/2026/ }));
    expect(await screen.findByRole('listitem', { name: 'Pre-order for Bob' })).toBeInTheDocument();
    expect(screen.getByLabelText('Pickup day')).toHaveValue('2026-11-25');
  });

  it('an overdue order is red, says to follow up, and shows name and phone', async () => {
    const { user } = await setup(async (d, s) => {
      await mk(d, s, 'Late Lim', '2026-11-19T16:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], true, '019-777');
    });
    await goTo(user, 'Pickups');
    const overdue = within(await screen.findByRole('region', { name: 'Overdue' }));
    const card = overdue.getByRole('listitem', { name: 'Pre-order for Late Lim' });
    expect(within(card).getByText('Not collected — follow up with customer')).toHaveClass('text-danger');
    expect(within(card).getByText('Late Lim')).toBeInTheDocument();
    expect(within(card).getByText('019-777')).toBeInTheDocument();
  });

  it('cancelling an unpaid order asks only for an optional reason, no PIN', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], true);
    });
    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Raj' })).getByRole('button', { name: 'Cancel' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Cancel pre-order' }));
    await user.type(dlg.getByLabelText('Reason (optional)'), 'changed mind');
    await user.click(dlg.getByRole('button', { name: 'Cancel order' }));
    await screen.findByText('No pickups on this day');
    expect(screen.queryByRole('dialog', { name: 'Manager PIN required' })).not.toBeInTheDocument();
    expect((await deps.db.preorders.toArray())[0]).toMatchObject({ status: 'cancelled', cancelReason: 'changed mind' });
  });

  it('cancelling an unpaid order works with no reason at all', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Raj', '2026-11-20T17:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], true);
    });
    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Raj' })).getByRole('button', { name: 'Cancel' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Cancel pre-order' })).getByRole('button', { name: 'Cancel order' }));
    await screen.findByText('No pickups on this day');
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('cancelled');
  });

  it('cancelling a paid order still needs the owner PIN', async () => {
    const { user, deps } = await setup(async (d, s) => {
      await mk(d, s, 'Siti', '2026-11-20T16:00:00+08:00', [{ variantId: 'croissant', qty: 1 }], false);
    });
    await goTo(user, 'Pickups');
    await user.click(within(await screen.findByRole('listitem', { name: 'Pre-order for Siti' })).getByRole('button', { name: 'Cancel' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Cancel pre-order' }));
    await user.type(dlg.getByLabelText('Reason'), 'customer changed mind');
    await user.click(dlg.getByRole('button', { name: 'Continue' }));
    const pin = within(await screen.findByRole('dialog', { name: 'Manager PIN required' }));
    for (const d of '111111') await user.click(pin.getByRole('button', { name: d }));
    await screen.findByText('No pickups on this day');
    expect((await deps.db.preorders.toArray())[0]!.status).toBe('cancelled');
  });

  it('New order goes to Sell with the Collect dialog open', async () => {
    const { user } = await setup();
    await goTo(user, 'Pickups');
    await user.click(screen.getByRole('button', { name: 'New order' }));
    await screen.findByRole('heading', { name: 'Sell' });
    const dlg = within(await screen.findByRole('dialog', { name: 'Collect' }));
    expect(dlg.getByRole('button', { name: 'Later' })).toHaveAttribute('aria-pressed', 'true');
  });
});
