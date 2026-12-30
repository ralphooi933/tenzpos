import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { grantManager, testDeps } from '../helpers';

/* The lock and discount rules, on the screens. */

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

type User = ReturnType<typeof userEvent.setup>;

async function signIn(user: User, pin: string) {
  for (const d of pin) await user.click(await screen.findByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Sell' });
}

async function start() {
  const deps = testDeps();
  const [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
  await deps.db.staff.update(aina, { roleId: undefined }); // a plain cashier
  await grantManager(deps, ben);
  await openShift(deps, ben, 10_000);
  const user = userEvent.setup();
  render(<DepsProvider deps={deps}><App /></DepsProvider>);
  return { deps, user, aina, ben };
}

const addCroissant = async (user: User) => {
  await user.click(await screen.findByRole('tab', { name: 'Sell' }));
  await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
};
const discount = async (user: User) => {
  await user.click(screen.getByRole('button', { name: 'Discount sale' }));
  const d = within(await screen.findByRole('dialog', { name: 'Discount sale' }));
  await user.click(d.getByRole('button', { name: '%' }));
  await user.type(d.getByLabelText('Percent'), '50');
  await user.type(d.getByLabelText('Reason'), 'friend');
  await user.click(d.getByRole('button', { name: 'Save' }));
};
const managerPin = async (user: User) => {
  const d = within(await screen.findByRole('dialog', { name: /Ask a manager/ }));
  for (const k of '111111') await user.click(d.getByRole('button', { name: k }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: /Ask a manager/ })).toBeNull());
};
const signedOut = () => waitFor(() => expect(screen.queryByRole('tab', { name: 'Sell' })).toBeNull());

describe('the lock', () => {
  it('locks on return when the tablet slept past five minutes, and keeps the cart', async () => {
    const { deps, user } = await start();
    await signIn(user, '222222');
    await addCroissant(user);
    deps.advance(4 * 60_000);
    fireEvent(window, new Event('focus'));
    expect(screen.getByRole('tab', { name: 'Sell' })).toBeInTheDocument();
    deps.advance(2 * 60_000);
    fireEvent(window, new Event('focus'));
    await signedOut();
    await signIn(user, '222222');
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    expect(await screen.findByRole('button', { name: /^Pay RM/ })).toHaveTextContent('4.50');
  }, 60_000);

  it.each([
    ['switched off', { active: false }],
    ['given another role', { roleId: 'role-test-manager' }],
  ])('locks when the signed-in person is %s', async (_, change) => {
    const { deps, user, aina } = await start();
    await signIn(user, '222222');
    await addCroissant(user);
    await deps.db.staff.update(aina, change);
    await signedOut();
    expect(sessionStorage.getItem('cartDraft')).toContain('croissant');
  }, 60_000);
});

describe('a discount in the cart', () => {
  it('is taken off, and said so, when a cashier signs in after the manager who gave it', async () => {
    const { user } = await start();
    await signIn(user, '333333');
    await addCroissant(user);
    await discount(user);
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: /^Lock/ }));
    await signIn(user, '222222');
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    expect(await screen.findByText(/discount was taken off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pay RM/ })).toHaveTextContent('4.50');
  }, 60_000);

  it('asks a manager again at payment once the approval is too old to sign', async () => {
    const { deps, user } = await start();
    await signIn(user, '222222');
    await addCroissant(user);
    await discount(user);
    await managerPin(user);
    // Longer than the approver's key is kept, with touches so the till does not lock.
    for (let i = 0; i < 3; i++) {
      deps.advance(4 * 60_000);
      await user.click(screen.getByRole('tab', { name: 'Sell' }));
    }
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    await user.click(await screen.findByRole('button', { name: 'Card' }));
    await user.click(screen.getByRole('button', { name: /^Complete/ }));
    expect(await screen.findByRole('dialog', { name: /Ask a manager/ })).toBeInTheDocument();
    expect(await deps.db.sales.count()).toBe(0);
    await managerPin(user);
    await screen.findByRole('dialog', { name: 'Receipt' });
    expect(await deps.db.sales.count()).toBe(1);
  }, 60_000);
});
