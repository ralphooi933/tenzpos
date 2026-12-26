import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { Payment } from '../../../src/counter/ui/screens/Payment';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, grantManager } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

type User = ReturnType<typeof userEvent.setup>;

async function setup() {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  const mount = async () => {
    const r = render(
      <DepsProvider deps={deps}>
        <App />
      </DepsProvider>,
    );
    for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
    await screen.findByRole('heading', { name: 'Sell' });
    return r;
  };
  return { deps, user, mount };
}

const croissant = /^Butter Croissant RM 4\.50$/;
const giftBox = /^Gift Box M RM 45\.00$/;

async function tapItem(user: User, name: RegExp) {
  await user.click(await screen.findByRole('button', { name }));
}

describe('sell screen', () => {
  it('shows no order type choice until another type is switched on, then adds the service charge for dine in', async () => {
    const { deps, user, mount } = await setup();
    const first = await mount();
    await tapItem(user, croissant);
    expect(screen.queryByRole('group', { name: 'Order type' })).toBeNull();
    first.unmount();

    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'], serviceChargeBp: 1000, serviceChargeOrderTypes: ['dine_in'] });
    await mount();
    const cart = screen.getByTestId('cart');
    await user.click(await within(cart).findByRole('button', { name: 'Dine in' }));
    expect(within(cart).getByText('Service charge')).toBeInTheDocument();
    expect(within(cart).getByTestId('cart-total')).toHaveTextContent('RM 4.95');
  });

  it('sells two croissants and a gift box for cash and shows the receipt', async () => {
    const { deps, user, mount } = await setup();
    await mount();
    await tapItem(user, croissant);
    await tapItem(user, croissant);
    await tapItem(user, giftBox);

    const cart = screen.getByTestId('cart');
    expect(within(cart).getByTestId('cart-total')).toHaveTextContent('RM 54.00');
    // The second tap increments the existing line.
    expect(within(cart).getAllByTestId('cart-line')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Pay RM 54.00' }));
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Cash' }));
    const complete = within(pay).getByRole('button', { name: 'Complete sale' });
    expect(complete).toBeDisabled();
    await user.click(within(pay).getByRole('button', { name: 'RM100' }));
    expect(within(pay).getByTestId('change')).toHaveTextContent('Change RM 46.00');
    await user.click(complete);

    const receipt = await screen.findByRole('dialog', { name: 'Receipt' });
    expect(within(receipt).getByText(/T1-000001/)).toBeInTheDocument();
    expect(within(receipt).getByRole('button', { name: /Printer not set up/ })).toBeDisabled();
    expect(await deps.db.sales.count()).toBe(1);

    await user.click(within(receipt).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
  });

  it('double-clicking Complete sale records one sale', async () => {
    const { deps, user, mount } = await setup();
    await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Cash' }));
    await user.click(within(pay).getByRole('button', { name: 'Exact' }));
    await user.dblClick(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    expect(await deps.db.sales.count()).toBe(1);
  });

  // In the full App a closed shift swaps the screen to OpenShift, so Payment is rendered on its own here
  // to cover the race where the shift closes (e.g. from another tab) while the dialog is open.
  it('shows an error and keeps the dialog open when no shift is open', async () => {
    const { deps, user } = await setup();
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    const settings = (await deps.db.settings.get('settings'))!;
    const ctx = await loadPricingContext(deps);
    const onPaid = vi.fn();
    const cart = {
      lines: [{ lineId: 'l1', variantId: 'croissant', qty: 1, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode: null,
      paymentMethod: null,
    };
    render(
      <DepsProvider deps={deps}>
        <Payment cart={cart} ctx={ctx} settings={settings} staff={aina} onPaid={onPaid} onClose={() => {}} />
      </DepsProvider>,
    );
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await closeShift(deps, aina.id, 10000);
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    expect(await within(pay).findByText('No shift is open — open a shift first')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Payment' })).toBeInTheDocument();
    expect(within(pay).getByRole('button', { name: 'Complete sale' })).toBeEnabled();
    expect(onPaid).not.toHaveBeenCalled();
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('maps a pricing failure at completion to plain English, keeping the minimum spend', async () => {
    const { deps, user } = await setup();
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    const settings = (await deps.db.settings.get('settings'))!;
    const ctx = await loadPricingContext(deps);
    const cart = {
      lines: [{ lineId: 'l1', variantId: 'giftboxM', qty: 1, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode: 'RM5OFF',
      paymentMethod: null,
    };
    render(
      <DepsProvider deps={deps}>
        <Payment cart={cart} ctx={ctx} settings={settings} staff={aina} onPaid={vi.fn()} onClose={() => {}} />
      </DepsProvider>,
    );
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    // The owner raises the minimum spend after the cart was priced.
    await deps.db.vouchers.update('v-rm5off', { minSpendSen: 10000 });
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    expect(await within(pay).findByText('Spend at least RM 100.00 to use this voucher')).toBeInTheDocument();
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('pays by card without a tendered amount', async () => {
    const { deps, user, mount } = await setup();
    await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    const [sale] = await deps.db.sales.toArray();
    expect(sale!.paymentMethod).toBe('card');
    expect(sale!.tenderedSen).toBeNull();
  });

  it('sends the optional payment reference with the sale', async () => {
    const { deps, user, mount } = await setup();
    await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.type(within(pay).getByRole('textbox', { name: 'Reference (optional)' }), '  AUTH 4821 ');
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    const [sale] = await deps.db.sales.toArray();
    expect(sale!.paymentRef).toBe('AUTH 4821');
  });

  it('an unknown voucher shows "Voucher code not found"', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Voucher' }));
    await user.type(screen.getByRole('textbox', { name: 'Voucher code' }), 'NOPE');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Voucher code not found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pay/ })).toBeDisabled();
  });

  it('applies the RM5OFF voucher', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, giftBox);
    await user.click(screen.getByRole('button', { name: 'Voucher' }));
    await user.type(screen.getByRole('textbox', { name: 'Voucher code' }), 'rm5off');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByRole('button', { name: 'Pay RM 40.00' })).toBeEnabled();
    // The button shows the applied voucher, and the dialog removes it.
    const applied = screen.getByRole('button', { name: 'Voucher RM5OFF applied' });
    expect(applied).toHaveClass('text-live');
    await user.click(applied);
    await user.click(within(screen.getByRole('dialog', { name: 'Voucher' })).getByRole('button', { name: 'Remove voucher' }));
    expect(screen.getByRole('button', { name: 'Voucher' })).not.toHaveClass('text-live');
    expect(screen.getByRole('button', { name: 'Pay RM 45.00' })).toBeEnabled();
  });

  it('a cart row is compact: tapping it opens the sheet, and qty, discount and remove work from there', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, giftBox);
    const cart = within(screen.getByTestId('cart'));
    const line = cart.getByTestId('cart-line');
    // No per-row controls any more.
    expect(within(line).queryByRole('button', { name: 'Discount' })).not.toBeInTheDocument();
    expect(within(line).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    expect(within(line).getByTestId('cart-line-qty')).toHaveTextContent('1');
    await user.click(within(line).getByRole('button'));
    const sheet = within(screen.getByRole('dialog', { name: 'Gift Box M' }));
    await user.click(sheet.getByRole('button', { name: 'More Gift Box M' }));
    expect(within(line).getByTestId('cart-line-qty')).toHaveTextContent('2');
    await user.click(sheet.getByRole('button', { name: 'Fewer Gift Box M' }));
    expect(within(line).getByTestId('cart-line-qty')).toHaveTextContent('1');
    await user.click(sheet.getByRole('button', { name: 'Remove' }));
    expect(cart.queryAllByTestId('cart-line')).toHaveLength(0);
  });

  it('a manual discount cannot be saved without a reason', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, giftBox);
    const line = within(screen.getByTestId('cart')).getByTestId('cart-line');
    await user.click(within(line).getByRole('button'));
    await user.click(within(screen.getByRole('dialog', { name: 'Gift Box M' })).getByRole('button', { name: 'Discount' }));
    const dlg = screen.getByRole('dialog', { name: 'Discount Gift Box M' });
    const pad = within(dlg).getByTestId('number-pad');
    for (const d of '500') await user.click(within(pad).getByRole('button', { name: d }));
    const save = within(dlg).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.type(within(dlg).getByRole('textbox', { name: 'Reason' }), 'Damaged box');
    expect(save).toBeEnabled();
    await user.click(save);
    expect(screen.getByRole('button', { name: 'Pay RM 40.00' })).toBeEnabled();
  });

  it('a percent cart discount applies to the whole sale', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, giftBox);
    await user.click(screen.getByRole('button', { name: 'Discount sale' }));
    const dlg = screen.getByRole('dialog', { name: 'Discount sale' });
    await user.click(within(dlg).getByRole('button', { name: '%' }));
    await user.type(within(dlg).getByRole('textbox', { name: 'Percent' }), '10');
    await user.type(within(dlg).getByRole('textbox', { name: 'Reason' }), 'Regular');
    await user.click(within(dlg).getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Pay RM 40.50' })).toBeEnabled();
  });

  it('an item with several variants opens a picker', async () => {
    const { user, mount } = await setup();
    await mount();
    await tapItem(user, /^Cake from RM 68\.00$/);
    const dlg = screen.getByRole('dialog', { name: 'Cake' });
    await user.click(within(dlg).getByRole('button', { name: /^Cake 8" RM 98\.00$/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pay RM 98.00' })).toBeInTheDocument();
  });

  it('the cart draft survives an unmount and remount', async () => {
    const { user, mount } = await setup();
    const first = await mount();
    await tapItem(user, croissant);
    await tapItem(user, croissant);
    first.unmount();

    await mount();
    expect(await screen.findByRole('button', { name: 'Pay RM 9.00' })).toBeInTheDocument();
    expect(within(screen.getByTestId('cart')).getByTestId('cart-line')).toHaveTextContent('Butter Croissant');
  });


  it('keeps the payment requestId in the draft, so a reload before the cart clears cannot sell twice', async () => {
    const { deps, user, mount } = await setup();
    const first = await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const draftId = (JSON.parse(sessionStorage.getItem('cartDraft')!) as { requestId?: string }).requestId;
    expect(typeof draftId).toBe('string');
    first.unmount();

    // The page reloads with the payment still open: the next payment reuses the same requestId.
    await mount();
    await user.click(await screen.findByRole('button', { name: 'Pay RM 4.50' }));
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    expect((await deps.db.sales.toArray()).map((s) => s.requestId)).toEqual([draftId]);
  });

  it('clears a restored draft whose sale was already committed', async () => {
    const { deps, user, mount } = await setup();
    const first = await mount();
    await tapItem(user, croissant);
    await user.click(screen.getByRole('button', { name: 'Pay RM 4.50' }));
    const draft = sessionStorage.getItem('cartDraft')!;
    const pay = screen.getByRole('dialog', { name: 'Payment' });
    await user.click(within(pay).getByRole('button', { name: 'Card' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    first.unmount();

    // As if the tab reloaded after the sale committed but before the cleared draft was saved.
    sessionStorage.setItem('cartDraft', draft);
    await mount();
    await expect.poll(() => within(screen.getByTestId('cart')).queryAllByTestId('cart-line').length).toBe(0);
    await expect.poll(() => sessionStorage.getItem('cartDraft')).toBeNull();
    expect(await deps.db.sales.count()).toBe(1);
  });
  it('a restored line for a removed item shows a message and can be removed', async () => {
    const { user, mount } = await setup();
    sessionStorage.setItem(
      'cartDraft',
      JSON.stringify({
        lines: [{ lineId: 'old-1', variantId: 'gone', qty: 1, manualDiscount: null }],
        cartManualDiscount: null,
        voucherCode: null,
        paymentMethod: null,
      }),
    );
    await mount();
    const line = await within(screen.getByTestId('cart')).findByTestId('cart-line');
    expect(within(line).getByText('Item no longer available')).toBeInTheDocument();
    await user.click(within(line).getByRole('button'));
    await user.click(within(screen.getByRole('dialog', { name: 'Unknown item' })).getByRole('button', { name: 'Remove' }));
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
  });
});
