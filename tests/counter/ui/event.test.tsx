import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGACY_PAYMENT_TYPES } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { cacheQrImages, qrImageFor } from '../../../src/counter/services/eventQr';
import { endEvent, startEvent } from '../../../src/counter/services/events';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { setMode } from '../../../src/shared/mode';
import { grantManager, testDeps } from '../helpers';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

beforeEach(() => {
  sessionStorage.clear();
  setMode({ edition: 'event', run: 'server' });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  setMode({ edition: 'full', run: 'server' });
});

const noPrint = new Proxy({}, { get: (_t, k) => vi.fn(async () => (k === 'isConfigured' ? false : undefined)) }) as unknown as PrintService;

async function signIn(deps: ReturnType<typeof testDeps>) {
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <PrintProvider service={noPrint}>
        <App />
      </PrintProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  return user;
}

/** The shop's four starting payment types, some with a QR picture. */
async function addTypes(deps: ReturnType<typeof testDeps>, qr: Record<string, string>) {
  await deps.db.paymentTypes.bulkPut(LEGACY_PAYMENT_TYPES.map((t) => ({ ...t, qrImageUrl: qr[t.id] ?? null })));
}

async function setup() {
  const deps = testDeps(); // 2026-11-20 09:00 MYT
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  return { deps, aina };
}

describe('an event day on the counter', () => {
  it('starts an event, opens the day, counts what was brought and pays by QR until sold out', async () => {
    const { deps } = await setup();
    await addTypes(deps, { duitnow: PNG });
    const user = await signIn(deps);

    await user.type(await screen.findByLabelText('Event name'), 'Night market');
    await user.click(screen.getByRole('button', { name: 'Start event' }));
    expect(await screen.findByRole('heading', { name: 'Night market: day 1' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open the day' }));
    await screen.findByRole('heading', { name: 'Sell' });
    expect(await deps.db.shifts.toArray()).toMatchObject([{ openingFloatSen: 10000 }]);

    await user.click(screen.getByRole('tab', { name: 'Event' }));
    await user.type(await screen.findByLabelText('How many Butter Croissant did you bring?'), '2');
    await user.click(screen.getByRole('button', { name: 'Save counts' }));
    expect(await screen.findByTestId('left-croissant')).toHaveTextContent('2 left');

    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    const croissant = await screen.findByRole('button', { name: /Butter Croissant/ });
    await user.click(croissant);
    await user.click(croissant);
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    await user.click(within(pay.getByRole('group', { name: 'Payment method' })).getByRole('button', { name: /DuitNow/ }));
    const qr = within(await screen.findByRole('dialog', { name: /Pay by .* QR/ }));
    expect(await qr.findByRole('img')).toHaveAttribute('src', PNG);
    expect(qr.getByTestId('qr-amount')).toHaveTextContent('RM 9.00');
    expect(qr.getByText(/does not check that the money arrived/)).toBeInTheDocument();
    // The computer's "Enter to pay" must not say the money came: only "Paid" does.
    (document.activeElement as HTMLElement | null)?.blur();
    await user.keyboard('{Enter}');
    await new Promise((r) => setTimeout(r, 100));
    expect(await deps.db.sales.count()).toBe(0);
    await user.type(qr.getByLabelText('Reference (optional)'), 'ref 123');
    await user.click(qr.getByRole('button', { name: 'Paid' }));
    await vi.waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
    expect((await deps.db.sales.toArray())[0]).toMatchObject({ paymentMethod: 'duitnow', paymentRef: 'ref 123' });
    expect(await deps.db.saleLines.toArray()).toMatchObject([{ qty: 2 }]);
    expect(await screen.findByText('Sold out')).toBeInTheDocument();
  }, 60_000);

  it('ends the event from the first screen once the day is closed', async () => {
    const { deps, aina } = await setup();
    await startEvent(deps, { name: 'Bazaar', startsOn: '2026-11-20', endsOn: '2026-11-20', floatSen: 5000, staffId: aina.id });
    const user = await signIn(deps);
    await user.click(await screen.findByRole('button', { name: 'End the event' }));
    await user.click(screen.getByRole('button', { name: 'Yes, end it' }));
    // With no event on, the next screen offers a new one that starts from this menu.
    expect(await screen.findByText(/Start from my last event's menu \(Bazaar\)/)).toBeInTheDocument();
    expect((await deps.db.events.toArray())[0]!.status).toBe('ended');
  }, 60_000);

  it('asks for a manager when a copied menu needs a permission the signed-in one lacks', async () => {
    const { deps, aina } = await setup();
    await startEvent(deps, { name: 'Bazaar', startsOn: '2026-11-20', endsOn: '2026-11-20', floatSen: 0, staffId: aina.id });
    await endEvent(deps, { staffId: aina.id });
    await deps.db.roles.toCollection().modify((r) => {
      r.permissions = r.permissions.filter((x) => x !== 'stock_in');
    });
    const user = await signIn(deps);
    await user.type(await screen.findByLabelText('Event name'), 'Next');
    await user.click(screen.getByRole('button', { name: 'Start event' }));
    expect(await screen.findByText('A manager enters their PIN to allow this.')).toBeInTheDocument();
    expect(await deps.db.events.count()).toBe(1);
  }, 60_000);

  it('can skip the event, and shows nothing of it when switched off', async () => {
    const { deps } = await setup();
    let user = await signIn(deps);
    await user.click(await screen.findByRole('button', { name: 'No event today: just open the till' }));
    expect(screen.getByRole('heading', { name: 'Open shift' })).toBeInTheDocument();
    cleanup();
    sessionStorage.clear();
    setMode({ edition: 'full', run: 'server' });
    user = await signIn(deps);
    await user.click(await screen.findByRole('button', { name: 'Open shift' }));
    await screen.findByRole('heading', { name: 'Sell' });
    expect(screen.queryByRole('tab', { name: 'Event' })).toBeNull();
  }, 60_000);
});

describe('the QR picture kept on the tablet', () => {
  const URL_ = 'https://x.supabase.co/storage/v1/object/public/product-photos/shop/q.png';

  it('is saved for use with no signal, and nothing outside the shop\'s own server is loaded', async () => {
    const { deps } = await setup();
    await deps.db.meta.put({ key: 'syncConfig', value: { url: 'https://x.supabase.co', anonKey: 'k' } });
    await addTypes(deps, { duitnow: URL_, card: 'https://evil.test/q.png' });
    const fetchFn = vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) }));
    await cacheQrImages(deps, fetchFn as unknown as typeof fetch);
    await cacheQrImages(deps, fetchFn as unknown as typeof fetch);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const duitnow = (await deps.db.paymentTypes.get('duitnow'))!;
    expect(await qrImageFor(deps, duitnow)).toBe('data:image/png;base64,AQID');
    expect(await qrImageFor(deps, (await deps.db.paymentTypes.get('card'))!)).toBeNull();
  });
});
