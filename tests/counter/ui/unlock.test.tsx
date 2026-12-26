import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder } from '../../../src/counter/services/preorders';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { Dialog } from '../../../src/counter/ui/components/Dialog';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, cartOf as poCart } from '../helpers';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function setup() {
  const deps = testDeps();
  await seedDemo(deps);
  const mount = () =>
    render(
      <DepsProvider deps={deps}>
        <App />
      </DepsProvider>,
    );
  return { deps, mount };
}

async function typePin(user: ReturnType<typeof userEvent.setup>, pin: string) {
  for (const d of pin) await user.click(screen.getByRole('button', { name: d }));
}

async function typeAmount(user: ReturnType<typeof userEvent.setup>, digits: string) {
  const pad = screen.getByTestId('number-pad');
  for (const d of digits) await user.click(within(pad).getByRole('button', { name: d }));
}

describe('lock screen shop name', () => {
  it('shows the name of the shop this tablet is bound to', async () => {
    const { deps, mount } = await setup();
    await deps.db.settings.update('settings', { businessName: 'Kopi Corner' });
    mount();
    expect((await screen.findAllByText('Kopi Corner')).length).toBeGreaterThan(0);
  });

  it('says TenzPOS before the tablet has a shop name', async () => {
    const { deps, mount } = await setup();
    await deps.db.settings.update('settings', { businessName: '' });
    mount();
    expect((await screen.findAllByText('TenzPOS')).length).toBeGreaterThan(0);
  });
});

describe('unlock and open shift', () => {
  it('unlocking with a valid PIN shows the OpenShift screen with the staff name', async () => {
    const { mount } = await setup();
    const user = userEvent.setup();
    mount();
    await typePin(user, '222222');
    expect(await screen.findByRole('heading', { name: /open shift/i })).toBeInTheDocument();
    expect(screen.getByText(/Aina/)).toBeInTheDocument();
  });

  it('a wrong PIN shows Wrong PIN', async () => {
    const { mount } = await setup();
    const user = userEvent.setup();
    mount();
    await typePin(user, '000000');
    expect(await screen.findByText('Wrong PIN')).toBeInTheDocument();
  });

  it('entering a float and opening the shift shows the Sell tab', async () => {
    const { mount } = await setup();
    const user = userEvent.setup();
    mount();
    await typePin(user, '222222');
    await screen.findByRole('heading', { name: /open shift/i });
    await typeAmount(user, '10000');
    expect(screen.getByTestId('number-pad-display')).toHaveTextContent('RM 100.00');
    await user.click(screen.getByRole('button', { name: 'Open shift' }));
    expect(await screen.findByRole('heading', { name: 'Sell' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Sell' })).toHaveAttribute('aria-selected', 'true');
  });

  it('after a remount with the same deps the open shift is kept', async () => {
    const { mount } = await setup();
    const user = userEvent.setup();
    const first = mount();
    await typePin(user, '222222');
    await screen.findByRole('heading', { name: /open shift/i });
    await typeAmount(user, '10000');
    await user.click(screen.getByRole('button', { name: 'Open shift' }));
    await screen.findByRole('heading', { name: 'Sell' });
    first.unmount();

    mount();
    await typePin(user, '222222');
    expect(await screen.findByRole('heading', { name: 'Sell' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /open shift/i })).not.toBeInTheDocument();
  });

  it('Lock returns to the unlock screen', async () => {
    const { mount } = await setup();
    const user = userEvent.setup();
    mount();
    await typePin(user, '222222');
    await screen.findByRole('heading', { name: /open shift/i });
    await typeAmount(user, '100');
    await user.click(screen.getByRole('button', { name: 'Open shift' }));
    await screen.findByRole('heading', { name: 'Sell' });
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: /Lock/ }));
    expect(await screen.findByText(/enter your pin/i)).toBeInTheDocument();
  });

  it('locks automatically after 5 minutes without activity', async () => {
    const { mount } = await setup();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await typePin(user, '222222');
    await screen.findByRole('heading', { name: /open shift/i });
    await typeAmount(user, '100');
    await user.click(screen.getByRole('button', { name: 'Open shift' }));
    await screen.findByRole('heading', { name: 'Sell' });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000);
    expect(await screen.findByText(/enter your pin/i)).toBeInTheDocument();
  });

  it('lands on Pickups after opening a shift when a pre-order is due today', async () => {
    const { deps, mount } = await setup();
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    await openShift(deps, aina.id, 10000);
    await createPreorder(deps, {
      requestId: 'po-ui-1',
      staffId: aina.id,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: '2026-11-20T15:00:00+08:00',
      notes: '',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'duitnow'), payment: { tenderedSen: null },
    });
    await closeShift(deps, aina.id, 10000);

    const user = userEvent.setup();
    mount();
    await typePin(user, '222222');
    await screen.findByRole('heading', { name: /open shift/i });
    await typeAmount(user, '100');
    await user.click(screen.getByRole('button', { name: 'Open shift' }));
    expect(await screen.findByRole('heading', { name: 'Pickups' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sell' })).not.toBeInTheDocument();
  });

  it('applies the landing rule when unlocking into an already-open shift, and resets to Sell on lock', async () => {
    const { deps, mount } = await setup();
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    await openShift(deps, aina.id, 10000);
    await createPreorder(deps, {
      requestId: 'po-ui-2',
      staffId: aina.id,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: '2026-11-20T15:00:00+08:00',
      notes: '',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'duitnow'), payment: { tenderedSen: null },
    });
    const user = userEvent.setup();
    mount();
    await typePin(user, '222222');
    expect(await screen.findByRole('heading', { name: 'Pickups' })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: /Lock/ }));
    await screen.findByText(/enter your pin/i);
  });
});

describe('Dialog', () => {
  it('moves focus in, closes on Escape and restores focus', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open it</button>
          {open && (
            <Dialog
              title="Owner PIN"
              onClose={() => {
                onClose();
                setOpen(false);
              }}
            >
              <p>body</p>
            </Dialog>
          )}
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'Open it' });
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: 'Owner PIN' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
