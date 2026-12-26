import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGACY_PAYMENT_TYPES } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { savePlannedCounts, loadPlannedCounts, startEvent, eventStock } from '../../../src/counter/services/events';
import { getOpenShift, openShift, shiftCashEvents } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { appMode, setMode, type Edition } from '../../../src/shared/mode';
import { grantManager, testDeps } from '../helpers';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const noPrint = new Proxy({}, { get: (_t, k) => vi.fn(async () => (k === 'isConfigured' ? false : undefined)) }) as unknown as PrintService;

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  setMode({ edition: 'full', run: 'server' });
});

/** A shop with SST, a service charge, a QR picture, dine-in and an open shift. */
async function shop() {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  const s = (await deps.db.settings.get('settings'))!;
  await deps.db.settings.put({
    ...s,
    sst: { enabled: true, rateBp: 600, sstNo: 'S1' },
    orderTypes: ['takeaway', 'dine_in'],
    serviceChargeBp: 1000,
    serviceChargeOrderTypes: ['takeaway'],
  });
  await deps.db.paymentTypes.bulkPut(LEGACY_PAYMENT_TYPES.map((t) => ({ ...t, qrImageUrl: t.id === 'duitnow' ? PNG : null })));
  await openShift(deps, aina.id, 10_000);
  return { deps, aina };
}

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
  await screen.findByRole('heading', { name: 'Sell' });
  return user;
}

async function fillCart(user: ReturnType<typeof userEvent.setup>) {
  const croissant = await screen.findByRole('button', { name: /Butter Croissant RM/ });
  await user.click(croissant);
  await user.click(croissant);
  await user.click(croissant);
  await user.click(screen.getByRole('button', { name: /Chocolate Muffin/ }));
}

/** Everything about the money a sale leaves behind, without ids and times. */
async function money(deps: ReturnType<typeof testDeps>) {
  const strip = <T extends object>(rows: T[]) =>
    rows.map((r) => JSON.parse(JSON.stringify(r, (k, v) => (/^(id|requestId|saleId|refId|shiftId|createdAt)$/.test(k) ? undefined : v))) as object);
  const shift = (await getOpenShift(deps))!;
  return {
    sales: strip(await deps.db.sales.toArray()),
    lines: strip(await deps.db.saleLines.toArray()),
    stock: strip((await deps.db.stockMovements.toArray()).filter((m) => m.type === 'sale')).map((m) => JSON.stringify(m)).sort(),
    cash: strip(await shiftCashEvents(deps, shift.id)),
  };
}

async function cashSale(edition: Edition) {
  setMode({ edition, run: 'server' });
  const { deps } = await shop();
  const user = await signIn(deps);
  await fillCart(user);
  const total = screen.getByTestId('cart-total').textContent;
  await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
  const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
  await user.click(within(pay.getByRole('group', { name: 'Payment method' })).getByRole('button', { name: 'Cash' }));
  if (edition === 'event') {
    for (const note of ['RM10', 'RM20', 'RM50', 'RM100']) expect(pay.getByRole('button', { name: note }).className).toContain('min-h-16');
  }
  await user.click(pay.getByRole('button', { name: 'RM50' }));
  await user.click(pay.getByRole('button', { name: 'Complete sale' }));
  await waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
  const out = { total, ...(await money(deps)) };
  cleanup();
  sessionStorage.clear();
  return out;
}

describe('money is the same in both editions', () => {
  it('for a cash sale with SST and a service charge', async () => {
    const full = await cashSale('full');
    const event = await cashSale('event');
    expect(full.sales).toHaveLength(1);
    expect(full.stock).toHaveLength(2);
    expect(full.cash.length).toBeGreaterThan(0);
    expect(event).toEqual(full);
  });
});

describe('the event counter', () => {
  it('has a QR pay button that records the same sale as choosing the type in the full version', async () => {
    setMode({ edition: 'full', run: 'server' });
    const full = await shop();
    let user = await signIn(full.deps);
    await fillCart(user);
    expect(screen.queryByRole('button', { name: 'QR pay' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Voucher' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add member' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Tables' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    let pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    expect(pay.getByRole('button', { name: /e-invoice/ })).toBeInTheDocument();
    await user.click(within(pay.getByRole('group', { name: 'Payment method' })).getByRole('button', { name: /DuitNow/ }));
    await user.click(pay.getByRole('button', { name: 'Complete sale' }));
    await waitFor(async () => expect(await full.deps.db.sales.count()).toBe(1));
    const fullMoney = await money(full.deps);
    cleanup();
    sessionStorage.clear();

    setMode({ edition: 'event', run: 'server' });
    const ev = await shop();
    user = await signIn(ev.deps);
    await fillCart(user);
    for (const name of ['Voucher', 'Add member']) expect(screen.queryByRole('button', { name })).toBeNull();
    for (const name of ['Tables', 'Bookings']) expect(screen.queryByRole('tab', { name })).toBeNull();
    expect(screen.getByRole('button', { name: /Butter Croissant RM/ })).toHaveAttribute('data-big');
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    expect(pay.queryByRole('button', { name: /e-invoice/ })).toBeNull();
    cleanup();
    sessionStorage.clear();

    const second = await shop();
    user = await signIn(second.deps);
    await fillCart(user);
    await user.click(screen.getByRole('button', { name: 'QR pay' }));
    await user.click(await screen.findByRole('button', { name: 'Paid' }));
    await waitFor(async () => expect(await second.deps.db.sales.count()).toBe(1));
    expect(await money(second.deps)).toEqual(fullMoney);
  });

  it('opens payment with no type chosen on Enter, like the Pay button, after a closed QR pay', async () => {
    setMode({ edition: 'event', run: 'server' });
    const { deps } = await shop();
    const user = await signIn(deps);
    await fillCart(user);
    await user.click(screen.getByRole('button', { name: 'QR pay' }));
    expect(await screen.findByRole('dialog', { name: /^Pay by .* QR$/ })).toBeInTheDocument();
    await user.click(within(screen.getByRole('dialog', { name: 'Payment' })).getByRole('button', { name: 'Close' }));
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Enter}');
    const pay = within(await screen.findByRole('dialog', { name: 'Payment' }));
    expect(screen.queryByRole('dialog', { name: /^Pay by .* QR$/ })).toBeNull();
    const methods = within(pay.getByRole('group', { name: 'Payment method' })).getAllByRole('button');
    for (const m of methods) expect(m).toHaveAttribute('aria-pressed', 'false');
  });

  it('follows the pulled shop setting, both ways, with nothing on the tablet changed', async () => {
    setMode({ edition: 'full', run: 'server' });
    const { deps } = await shop();
    await signIn(deps);
    const counts = async () => [await deps.db.items.count(), await deps.db.variants.count(), await deps.db.shifts.count()];
    const before = await counts();
    const s = (await deps.db.settings.get('settings'))!;
    await deps.db.settings.put({ ...s, edition: 'event' });
    expect(await screen.findByRole('tab', { name: 'Event' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Tables' })).toBeNull();
    expect(appMode().edition).toBe('event');
    await deps.db.settings.put({ ...s, edition: 'full' });
    expect(await screen.findByRole('tab', { name: 'Tables' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Event' })).toBeNull();
    expect(await counts()).toEqual(before);
  });

  it('writes the numbers typed in the setup guide to the event when it starts', async () => {
    setMode({ edition: 'event', run: 'server' });
    const deps = testDeps();
    await seedDemo(deps);
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    await savePlannedCounts(deps, { croissant: 40, gone: 3 });
    await startEvent(deps, { name: 'Bazaar', startsOn: '2026-11-20', endsOn: '2026-11-21', floatSen: 0, staffId: aina.id });
    expect((await eventStock(deps)).croissant).toMatchObject({ left: 40 });
    expect(await loadPlannedCounts(deps)).toEqual({});
    // One action carries the start and the typed numbers; the server works out the stock movements.
    expect((await deps.db.outbox.toArray()).map((o) => o.payload)).toMatchObject([{ kind: 'event', op: 'start', counts: [{ variantId: 'croissant', brought: 40 }] }]);
  });
});
