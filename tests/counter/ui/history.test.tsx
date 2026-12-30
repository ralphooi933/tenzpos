import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CartInput } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, cartOf as poCart } from '../helpers';

type T = ReturnType<typeof testDeps>;

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const cartOf = (variantId: string, qty: number, paymentMethod: CartInput['paymentMethod']): CartInput => ({
  lines: [{ lineId: 'l1', variantId, qty, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod,
});

const sell = (deps: T, staffId: string, requestId: string, qty = 3, source?: 'counter' | 'preorder') =>
  completeSale(deps, { requestId, staffId, cart: cartOf('croissant', qty, 'card'), tenderedSen: null, source });

async function setup(before: (deps: T, ainaId: string) => Promise<void> = (d, a) => sell(d, a, 'sale-1').then(() => {})) {
  const deps = testDeps();
  await seedDemo(deps);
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
  await screen.findByRole('heading', { name: 'Sell' });
  await user.click(screen.getByRole('tab', { name: 'Transaction' }));
  return { deps, user };
}

type User = Awaited<ReturnType<typeof setup>>['user'];

async function openSale(user: User) {
  await user.click(await screen.findByRole('button', { name: /T1-000001/ }));
  return screen.findByRole('dialog', { name: /Sale T1-000001/ });
}

async function enterPin(user: User, pin: string) {
  const dlg = await screen.findByRole('dialog', { name: 'Manager PIN required' });
  for (const d of pin) await user.click(within(dlg).getByRole('button', { name: d }));
}

async function refundOneCroissant(user: User, pin: string) {
  const detail = await openSale(user);
  await user.click(within(detail).getByRole('button', { name: 'Refund' }));
  const dlg = await screen.findByRole('dialog', { name: 'Refund' });
  await user.click(within(dlg).getByRole('button', { name: /^More/ }));
  expect(within(dlg).getByTestId('refund-total')).toHaveTextContent('RM 4.50');
  await user.type(within(dlg).getByLabelText('Reason'), 'burnt');
  await user.click(within(dlg).getByRole('button', { name: 'Confirm refund' }));
  await enterPin(user, pin);
}

describe('history screen', () => {
  it("lists today's sales with receipt no, total, method and status", async () => {
    const { user } = await setup();
    const row = await screen.findByRole('button', { name: /T1-000001/ });
    expect(row).toHaveTextContent('RM 13.50');
    expect(row).toHaveTextContent(/card/i);
    expect(row).toHaveTextContent('Completed');
    expect(row).toHaveTextContent('09:00');
    const detail = await openSale(user);
    expect(within(detail).getByTestId('receipt')).not.toHaveTextContent('REPRINT');
    await user.click(within(detail).getByRole('button', { name: 'Reprint' }));
    expect(within(detail).getByTestId('receipt')).toHaveTextContent('REPRINT');
  });

  it('finds a sale by receipt number or exact amount', async () => {
    const { user } = await setup();
    const box = await screen.findByRole('searchbox', { name: 'Search receipt or amount' });
    await user.type(box, 't1-0000');
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, '13.50');
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, '13.55');
    expect(await screen.findByText('No sales found')).toBeInTheDocument();
  });

  it('refunds one croissant with the owner PIN and updates the remaining quantity', async () => {
    const { deps, user } = await setup();
    await refundOneCroissant(user, '111111');
    const detail = await screen.findByRole('dialog', { name: /Sale T1-000001/ });
    expect(await within(detail).findByText(/Refund RM 4\.50/)).toBeInTheDocument();
    expect(within(detail).getByTestId('line-remaining')).toHaveTextContent('Remaining 2');
    const refunds = await deps.db.refunds.toArray();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.reason).toBe('burnt');
    expect(refunds[0]!.totalSen).toBe(450);
    expect((await deps.db.stockMovements.toArray()).filter((m) => m.type === 'refund_return')).toHaveLength(1);
    await user.click(within(detail).getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toHaveTextContent('Partly refunded');
  });

  it('rejects a refund approved with a non-owner PIN', async () => {
    const { deps, user } = await setup();
    await refundOneCroissant(user, '222222');
    expect(await screen.findByText('Manager PIN needed')).toBeInTheDocument();
    expect(await deps.db.refunds.count()).toBe(0);
  });

  it('voids a sale and shows it as Voided with no further actions', async () => {
    const { deps, user } = await setup();
    const detail = await openSale(user);
    await user.click(await within(detail).findByRole('button', { name: 'Void' }));
    await enterPin(user, '111111');
    const after = await screen.findByRole('dialog', { name: /Sale T1-000001/ });
    expect(await within(after).findByText('Voided')).toBeInTheDocument();
    expect(within(after).queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();
    expect(within(after).queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument();
    expect((await deps.db.sales.toArray())[0]!.status).toBe('voided');
  });

  it('shows Refunded once every unit is refunded', async () => {
    const { user } = await setup();
    const detail = await openSale(user);
    await user.click(within(detail).getByRole('button', { name: 'Refund' }));
    const dlg = await screen.findByRole('dialog', { name: 'Refund' });
    for (let i = 0; i < 3; i++) await user.click(within(dlg).getByRole('button', { name: /^More/ }));
    expect(within(dlg).getByRole('button', { name: /^More/ })).toBeDisabled();
    await user.type(within(dlg).getByLabelText('Reason'), 'all bad');
    await user.click(within(dlg).getByRole('button', { name: 'Confirm refund' }));
    await enterPin(user, '111111');
    const after = await screen.findByRole('dialog', { name: /Sale T1-000001/ });
    expect(await within(after).findByText('Refunded')).toBeInTheDocument();
    expect(within(after).queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument();
  });

  it('hides Void for a sale from a closed shift', async () => {
    const { user } = await setup(async (deps, aina) => {
      await sell(deps, aina, 'sale-1');
      await closeShift(deps, aina, 10000);
      await openShift(deps, aina, 10000);
    });
    const detail = await openSale(user);
    expect(within(detail).getByRole('button', { name: 'Refund' })).toBeInTheDocument();
    expect(within(detail).queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();
  });


  it('hides Refund on an uncollected pre-order sale and points to Pickups', async () => {
    const { user } = await setup(async (deps, aina) => {
      await createPreorder(deps, {
        requestId: 'po-1',
        staffId: aina,
        customerName: 'Siti',
        phone: '0123',
        pickupAt: '2026-11-21T10:00:00+08:00',
        notes: '',
        cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
    });
    const detail = await openSale(user);
    expect(within(detail).queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument();
    expect(within(detail).getByText('Cancel it from Pickups')).toBeInTheDocument();
  });

  it('shows Refund on a collected pre-order sale', async () => {
    const { user } = await setup(async (deps, aina) => {
      const p = await createPreorder(deps, {
        requestId: 'po-1',
        staffId: aina,
        customerName: 'Siti',
        phone: '0123',
        pickupAt: '2026-11-21T10:00:00+08:00',
        notes: '',
        cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    });
    const detail = await openSale(user);
    expect(within(detail).getByRole('button', { name: 'Refund' })).toBeInTheDocument();
    expect(within(detail).queryByText('Cancel it from Pickups')).not.toBeInTheDocument();
  });

  it('says to wait when the owner PIN is locked', async () => {
    const { deps, user } = await setup();
    // Locked after this staff member unlocked, e.g. by wrong owner PINs elsewhere.
    await deps.db.meta.put({ key: 'pinLockUntil', value: '2026-11-20T01:05:00.000Z' });
    await refundOneCroissant(user, '111111');
    expect(await screen.findByText('Too many tries — wait 5 minutes')).toBeInTheDocument();
    expect(await deps.db.refunds.count()).toBe(0);
  });

  it('previews the last cash refund as what is left of the cash total', async () => {
    const { user } = await setup(async (d, a) => {
      await d.db.variants.update('croissant', { priceSen: 382 });
      const { sale, lines } = await completeSale(d, { requestId: 'sale-1', staffId: a, cart: cartOf('croissant', 3, 'cash'), tenderedSen: 2000 });
      for (const rid of ['rf-1', 'rf-2']) {
        await refundSale(d, { requestId: rid, staffId: a, ownerPin: '111111', saleId: sale.id, reason: 'x', lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }] });
      }
    });
    const detail = await openSale(user);
    await user.click(within(detail).getByRole('button', { name: 'Refund' }));
    const dlg = await screen.findByRole('dialog', { name: 'Refund' });
    await user.click(within(dlg).getByRole('button', { name: /^More/ }));
    expect(within(dlg).getByTestId('refund-total')).toHaveTextContent('RM 3.80');
  });
  it('hides Void for a pre-order sale', async () => {
    const { user } = await setup(async (deps, aina) => {
      await sell(deps, aina, 'sale-1', 3, 'preorder');
    });
    const detail = await openSale(user);
    expect(within(detail).queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();
  });

  it("lists only today's sales by default, finds older ones by receipt no or amount", async () => {
    const { user } = await setup(async (deps, aina) => {
      await sell(deps, aina, 'sale-1', 3);
      deps.advance(24 * 3600_000);
    });
    expect(await screen.findByText('Nothing on this day')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /T1-000001/ })).not.toBeInTheDocument();
    const box = screen.getByRole('searchbox', { name: 'Search receipt or amount' });
    await user.type(box, 'T1-000001');
    const row = await screen.findByRole('button', { name: /T1-000001/ });
    expect(row).toHaveTextContent('20/11/2026 09:00');
    await user.clear(box);
    await user.type(box, 'RM 13.50');
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
  });

  it('lists the newest sale first', async () => {
    await setup(async (deps, aina) => {
      await sell(deps, aina, 'sale-1', 1);
      deps.advance(60_000);
      await sell(deps, aina, 'sale-2', 2);
      deps.advance(60_000);
      await sell(deps, aina, 'sale-3', 3);
    });
    await screen.findByRole('button', { name: /T1-000003/ });
    const rows = screen.getAllByRole('button', { name: /^T1-00000\d/ });
    expect(rows.map((r) => /T1-00000\d/.exec(r.textContent ?? '')![0])).toEqual(['T1-000003', 'T1-000002', 'T1-000001']);
  });

  it('switches day with the previous/next buttons and the date picker', async () => {
    const { user } = await setup(async (deps, aina) => {
      await sell(deps, aina, 'sale-1', 3);
      deps.advance(24 * 3600_000);
    });
    expect(await screen.findByText('Nothing on this day')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next day' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Next day' }));
    expect(await screen.findByText('Nothing on this day')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next day' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-11-20' } });
    expect(await screen.findByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(await screen.findByText('Nothing on this day')).toBeInTheDocument();
  });

  it('lists pre-orders placed and collected, tags pre-order sales, and filters', async () => {
    const { user } = await setup(async (deps, aina) => {
      const p = await createPreorder(deps, {
        requestId: 'po-1',
        staffId: aina,
        customerName: 'Siti',
        phone: '0123',
        pickupAt: '2026-11-21T10:00:00+08:00',
        notes: '',
        cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      deps.advance(60_000);
      await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    });
    const placed = await screen.findByRole('button', { name: 'Pre-order for Siti, placed' });
    expect(placed).toHaveTextContent('Placed');
    expect(placed).toHaveTextContent('21/11/2026 10:00');
    const collected = screen.getByRole('button', { name: 'Pre-order for Siti, collected' });
    expect(collected).toHaveTextContent('Collected');
    const saleRow = screen.getByRole('button', { name: /T1-000001/ });
    expect(saleRow).toHaveTextContent('Pre-order');
    await user.click(collected);
    const dlg = within(await screen.findByRole('dialog', { name: 'Pre-order for Siti' }));
    expect(dlg.getByText(/Pickup 21\/11\/2026 10:00/)).toBeInTheDocument();
    await user.click(dlg.getByRole('button', { name: 'Close' }));

    await user.click(screen.getByRole('button', { name: 'Sales' }));
    expect(screen.queryByRole('button', { name: /^Pre-order for Siti/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /T1-000001/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pre-orders' }));
    expect(screen.getAllByRole('button', { name: /^Pre-order for Siti/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /T1-000001/ })).not.toBeInTheDocument();
  });

  it('rejects a void approved with a non-owner PIN', async () => {
    const { deps, user } = await setup();
    const detail = await openSale(user);
    await user.click(within(detail).getByRole('button', { name: 'Void' }));
    await enterPin(user, '222222');
    expect(await screen.findByText('Manager PIN needed')).toBeInTheDocument();
    expect((await deps.db.sales.toArray())[0]!.status).toBe('completed');
  });
});

describe('refund dialog labels', () => {
  it('names the per-line return-to-stock checkbox and the reason box', async () => {
    const { user } = await setup();
    const detail = await openSale(user);
    await user.click(within(detail).getByRole('button', { name: 'Refund' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Refund' }));
    expect(dlg.getByRole('checkbox', { name: 'Return Butter Croissant to stock' })).toBeChecked();
    expect(dlg.getByRole('textbox', { name: 'Reason' })).toBeInTheDocument();
  });
});
