import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGACY_PAYMENT_TYPES } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { setMode } from '../../../src/shared/mode';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';
import { grantManager, testDeps } from '../helpers';

/* Attack: the QR overlay's amount against the sale that "Paid" records. */

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const noPrint = new Proxy({}, { get: (_t, k) => vi.fn(async () => (k === 'isConfigured' ? false : undefined)) }) as unknown as PrintService;

beforeEach(() => {
  sessionStorage.clear();
  setMode({ edition: 'event', run: 'server' });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  setMode({ edition: 'full', run: 'server' });
});

async function shop() {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await deps.db.paymentTypes.bulkPut(LEGACY_PAYMENT_TYPES.map((t) => ({ ...t, qrImageUrl: t.id === 'duitnow' ? PNG : null })));
  await openShift(deps, aina.id, 0);
  return deps;
}

async function toQr(deps: ReturnType<typeof testDeps>) {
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
  await user.click(within(pay.getByRole('group', { name: 'Payment method' })).getByRole('button', { name: /DuitNow/ }));
  const qr = within(await screen.findByRole('dialog', { name: /Pay by .* QR/ }));
  const sen = () => Math.round(Number(qr.getByTestId('qr-amount').textContent!.replace(/[^0-9.]/g, '')) * 100);
  return { user, qr, sen };
}

describe('the amount the customer scanned is the amount recorded', () => {
  it('EV-9a when a price arrives from the back office while they pay', async () => {
    const deps = await shop();
    const { user, qr, sen } = await toQr(deps);
    const scanned = sen();
    expect(scanned).toBe(450);
    await deps.db.variants.update('croissant', { priceSen: 900 }); // a pull
    await user.click(qr.getByRole('button', { name: 'Paid' }));
    await new Promise((r) => setTimeout(r, 300));
    const sales = await deps.db.sales.toArray();
    // Either it is recorded as scanned, or the seller is told and nothing is recorded.
    for (const s of sales) expect(s.summary.totalSen).toBe(scanned);
  }, 60_000);

  it('EV-9b when a timed promotion ends while they pay', async () => {
    const deps = await shop();
    await deps.db.campaigns.put(makeCampaign({ endsAt: '2026-11-20T09:01:00+08:00' }));
    await deps.db.promotions.put(makeCondition('p', { type: 'percent_off', bp: 5000 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] }));
    const { user, qr, sen } = await toQr(deps);
    const scanned = sen();
    expect(scanned).toBe(225);
    deps.advance(120_000);
    await user.click(qr.getByRole('button', { name: 'Paid' }));
    await new Promise((r) => setTimeout(r, 300));
    for (const s of await deps.db.sales.toArray()) expect(s.summary.totalSen).toBe(scanned);
  }, 60_000);

  it('HELD a double tap on "Paid" records one sale', async () => {
    const deps = await shop();
    const { user, qr } = await toQr(deps);
    await user.dblClick(qr.getByRole('button', { name: 'Paid' }));
    await waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
    await new Promise((r) => setTimeout(r, 200));
    expect(await deps.db.sales.count()).toBe(1);
  }, 60_000);
});

describe('a tablet that still has an unpaid table bill when the shop becomes an Event shop', () => {
  for (const edition of ['full', 'event'] as const) {
    it(`EV-10 (${edition}) keeps a screen to settle it`, async () => {
      setMode({ edition, run: 'server' });
      const deps = await shop();
      const s = (await deps.db.settings.get('settings'))!;
      await deps.db.settings.put({ ...s, orderTypes: ['takeaway', 'dine_in'] });
      await deps.db.openOrders.put({ id: 'o1', status: 'open', tableId: 't1' } as never);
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
      expect(await screen.findByRole('tab', { name: 'Tables' })).toBeInTheDocument();
    }, 60_000);
  }
});
