import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Settings } from '../../../src/counter/db/schema';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

function fakePrint() {
  return {
    isConfigured: vi.fn<PrintService['isConfigured']>(async () => true),
    printSale: vi.fn<PrintService['printSale']>(async () => {}),
    printLast: vi.fn<PrintService['printLast']>(async () => ({ receiptNo: 'x' })),
    printTest: vi.fn<PrintService['printTest']>(async () => {}),
    openDrawer: vi.fn<PrintService['openDrawer']>(async () => {}),
    printOrderSlip: vi.fn<PrintService['printOrderSlip']>(async () => {}),
    printBill: vi.fn<PrintService['printBill']>(async () => {}),
    printDeposit: vi.fn<PrintService['printDeposit']>(async () => {}),
    printKitchen: vi.fn<PrintService['printKitchen']>(async () => {}),
    printSetupTest: vi.fn<PrintService['printSetupTest']>(async () => {}),
  };
}

async function setup(settingsPatch: Partial<Settings> = {}) {
  const deps = testDeps(); // 2026-11-20 09:00 MYT
  await seedDemo(deps);
  if (Object.keys(settingsPatch).length > 0) await deps.db.settings.update('settings', settingsPatch);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  const print = fakePrint();
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <PrintProvider service={print as PrintService}>
        <App />
      </PrintProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  return { deps, user, print };
}

type User = Awaited<ReturnType<typeof setup>>['user'];

const croissant = /^Butter Croissant RM 4\.50$/;
const muffin = /^Chocolate Muffin RM 5\.50$/;
const tap = async (user: User, name: RegExp) => user.click(await screen.findByRole('button', { name }));

async function openCollect(user: User) {
  await user.click(screen.getByRole('button', { name: /^(Collect later|Collect: .+ · .+)$/ }));
  return within(await screen.findByRole('dialog', { name: 'Collect' }));
}

async function fillLater(user: User, dlg: ReturnType<typeof within>, over: { date?: string } = {}) {
  await user.click(dlg.getByRole('button', { name: 'Later' }));
  await user.clear(dlg.getByLabelText('Pickup date'));
  await user.type(dlg.getByLabelText('Pickup date'), over.date ?? '2026-11-28');
  await user.selectOptions(dlg.getByLabelText('Pickup time'), '10:00');
  await user.type(dlg.getByLabelText('Customer name'), 'Ahmad');
  await user.type(dlg.getByLabelText('Phone'), '012-3456789');
}

describe('Collect control at checkout', () => {
  it('defaults to Now, and a normal sale needs no extra tap', async () => {
    const { deps, user } = await setup();
    expect(screen.getByRole('button', { name: 'Collect: Now' })).toBeInTheDocument();
    await tap(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    // No pre-order choice when the customer takes it now.
    expect(pay.queryByRole('button', { name: 'Pay at collection' })).not.toBeInTheDocument();
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    const receipt = within(await screen.findByRole('dialog', { name: 'Receipt' }));
    expect(receipt.getByTestId('receipt').textContent).not.toContain('Collect:');
    expect(await deps.db.preorders.count()).toBe(0);
    expect((await deps.db.sales.toArray())[0]!.source).toBe('counter');
  });

  it('picking a later time requires name and phone', async () => {
    const { user } = await setup();
    const dlg = await openCollect(user);
    // Opens straight on the customer details, no extra tap.
    expect(dlg.getByLabelText('Customer name')).toBeInTheDocument();
    const save = dlg.getByRole('button', { name: 'Save' });
    await user.selectOptions(dlg.getByLabelText('Pickup time'), '10:00');
    expect(save).toBeDisabled();
    await user.type(dlg.getByLabelText('Customer name'), 'Ahmad');
    expect(save).toBeDisabled();
    await user.type(dlg.getByLabelText('Phone'), '012-3456789');
    expect(save).toBeEnabled();
    await user.click(save);
    expect(screen.getByRole('button', { name: /^Collect: \d+ \w{3} 10:00 · Ahmad$/ })).toBeInTheDocument();
  });

  it('the highlight slides to Later when opened and back to Now when cancelled', async () => {
    const { user } = await setup();
    const indicator = () => screen.getByTestId('collect-indicator');
    expect(indicator()).toHaveAttribute('data-later', 'false');
    await openCollect(user);
    expect(indicator()).toHaveAttribute('data-later', 'true');
    await user.click(within(screen.getByRole('dialog', { name: 'Collect' })).getByRole('button', { name: 'Close' }));
    expect(indicator()).toHaveAttribute('data-later', 'false');
  });

  it('warns about a closed date but still lets the cashier continue', async () => {
    const { user } = await setup({ holidays: ['2026-12-25'] });
    const dlg = await openCollect(user);
    await fillLater(user, dlg, { date: '2026-12-25' });
    expect(dlg.getByText('Shop is closed on 25/12/2026')).toBeInTheDocument();
    expect(dlg.getByRole('button', { name: 'Save' })).toBeEnabled();
    await user.clear(dlg.getByLabelText('Pickup date'));
    await user.type(dlg.getByLabelText('Pickup date'), '2026-12-26');
    expect(dlg.queryByText(/Shop is closed on/)).not.toBeInTheDocument();
  });

  it('Pay at collection saves an unpaid order, shows and prints the order slip, and clears the cart', async () => {
    const { deps, user, print } = await setup();
    await tap(user, croissant);
    await tap(user, muffin);
    const dlg = await openCollect(user);
    await fillLater(user, dlg);
    await user.click(dlg.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Collect: 28 Nov 10:00 · Ahmad' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pay RM 10.00' }));

    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    expect(pay.getByText(/Ahmad/)).toBeInTheDocument();
    await user.click(pay.getByRole('button', { name: 'Pay at collection' }));
    expect(pay.queryByRole('button', { name: 'Card' })).not.toBeInTheDocument();
    await user.click(pay.getByRole('button', { name: 'Save order' }));

    const slip = within(await screen.findByRole('dialog', { name: 'Order slip' }));
    const text = slip.getByTestId('order-slip').textContent!;
    expect(text).toContain('ORDER — NOT PAID');
    expect(text).toContain('RM 10.00 due at collection');
    expect(text).toContain('Collect: 28/11/2026 10:00');

    const [order] = await deps.db.preorders.toArray();
    expect(order).toMatchObject({ saleId: null, status: 'open', dueSen: 1000, customerName: 'Ahmad' });
    expect(await deps.db.sales.count()).toBe(0);

    await user.click(await slip.findByRole('button', { name: 'Print' }));
    expect(print.printOrderSlip).toHaveBeenCalledWith(order!.id);
    await user.click(slip.getByRole('button', { name: 'Done' }));
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Collect: Now' })).toBeInTheDocument();
  });

  it('Pay at collection is not offered for a cart with a discount, and the reason is shown', async () => {
    const { deps, user } = await setup();
    await tap(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Voucher' }));
    await user.type(screen.getByLabelText('Voucher code'), 'RM5OFF');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    const dlg = await openCollect(user);
    await fillLater(user, dlg);
    await user.click(dlg.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    expect(pay.getByRole('button', { name: 'Pay at collection' })).toBeDisabled();
    expect(pay.getByText(/Discounts and vouchers are added when the customer pays/)).toBeInTheDocument();
    expect(await deps.db.preorders.count()).toBe(0);
  });

  it('Pay now with Collect set takes the payment, makes a paid pre-order, and the receipt shows when to collect', async () => {
    const { deps, user } = await setup();
    await tap(user, croissant);
    const dlg = await openCollect(user);
    await fillLater(user, dlg);
    await user.click(dlg.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    const receipt = within(await screen.findByRole('dialog', { name: 'Receipt' }));
    expect(receipt.getByTestId('receipt').textContent).toContain('Collect: 28/11/2026 10:00');
    const [order] = await deps.db.preorders.toArray();
    expect(order).toMatchObject({ status: 'open', frozenLines: null, customerName: 'Ahmad', phone: '012-3456789' });
    expect(order!.saleId).not.toBeNull();
    expect((await deps.db.sales.toArray())[0]!.source).toBe('preorder');
  });
});

describe('E-invoice step at payment', () => {
  it('is optional, checks what is typed, and puts the buyer on the sale', async () => {
    const { deps, user } = await setup();
    await tap(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    await user.click(pay.getByRole('button', { name: 'Customer wants an e-invoice' }));
    const form = within(screen.getByRole('dialog', { name: 'E-invoice details' }));
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(form.getByRole('alert')).toHaveTextContent('Enter the buyer name');
    await user.type(form.getByLabelText('Buyer name'), 'Ah Kow');
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(form.getByRole('alert')).toHaveTextContent('TIN or an ID number');
    await user.selectOptions(form.getByLabelText('ID type'), 'NRIC');
    await user.type(form.getByLabelText('ID number'), '12');
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(form.getByRole('alert')).toHaveTextContent('12 digits');
    await user.type(form.getByLabelText('ID number'), '3456789012');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await user.click(pay.getByRole('button', { name: 'Card' }));
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: /Receipt|Sale/ });
    const [sale] = await deps.db.sales.toArray();
    expect(sale!.buyer).toMatchObject({ name: 'Ah Kow', idType: 'NRIC', idNo: '123456789012' });
  });
});
