import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGACY_PAYMENT_TYPES } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { setMode } from '../../../src/shared/mode';
import { testDeps } from '../helpers';

/* The amount the customer was shown is the amount recorded; a change in between is shown and confirmed first. */

const noPrint = new Proxy({}, { get: (_t, k) => vi.fn(async () => (k === 'isConfigured' ? false : undefined)) }) as unknown as PrintService;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  setMode({ edition: 'full', run: 'server' });
});

async function toPayment(edition: 'full' | 'event', method: RegExp) {
  setMode({ edition, run: 'server' });
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await deps.db.paymentTypes.bulkPut(LEGACY_PAYMENT_TYPES.map((t) => ({ ...t, qrImageUrl: t.id === 'duitnow' ? 'data:image/png;base64,iVBORw0KGgo=' : null })));
  await openShift(deps, aina.id, 0);
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <PrintProvider service={noPrint}>
        <App />
      </PrintProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  await user.click(await screen.findByRole('button', { name: /Butter Croissant RM/ }));
  await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
  const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
  await user.click(within(pay.getByRole('group', { name: 'Payment method' })).getByRole('button', { name: method }));
  return { deps, user, pay };
}

describe('a price that changed while the payment was open', () => {
  it('is not charged until the cashier takes it (card, full version)', async () => {
    const { deps, user, pay } = await toPayment('full', /Card/);
    await deps.db.variants.update('croissant', { priceSen: 900 });
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    expect(await pay.findByText(/changed from RM 4\.50 to RM 9\.00\. Nothing was saved/)).toBeInTheDocument();
    expect(await deps.db.sales.count()).toBe(0);
    await user.click(pay.getByRole('button', { name: 'Use the new price' }));
    await vi.waitFor(() => expect(pay.getByRole('button', { name: 'Complete sale' })).toBeEnabled());
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    await vi.waitFor(async () => expect((await deps.db.sales.toArray()).map((s) => s.summary.totalSen)).toEqual([900]));
  }, 60_000);

  it('can be recorded as shown for a customer who has already paid by the QR', async () => {
    const { deps, user } = await toPayment('event', /DuitNow/);
    const qr = within(await screen.findByRole('dialog', { name: /Pay by .* QR/ }));
    await deps.db.variants.update('croissant', { priceSen: 900 });
    await user.click(qr.getByRole('button', { name: 'Paid' }));
    await user.click(await qr.findByRole('button', { name: /Customer already paid RM 4\.50/ }));
    await vi.waitFor(async () => expect((await deps.db.sales.toArray()).map((s) => s.summary.totalSen)).toEqual([450]));
    expect(await deps.db.saleLines.toArray()).toMatchObject([{ unitPriceSen: 450 }]);
  }, 60_000);
});
