import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { hashPin } from '../../../src/counter/services/pin';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps } from '../helpers';

/* A PIN changed elsewhere locks the till, so the next sign-in makes a new key. */

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

type User = ReturnType<typeof userEvent.setup>;
const type = async (user: User, pin: string) => {
  for (const d of pin) await user.click(await screen.findByRole('button', { name: d }));
};
const signIn = async (user: User, pin: string) => {
  await type(user, pin);
  await screen.findByRole('tab', { name: 'Sell' });
};

async function start() {
  const deps = testDeps();
  const [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
  await openShift(deps, ben, 10_000);
  const user = userEvent.setup();
  const mount = () => render(<DepsProvider deps={deps}><App /></DepsProvider>);
  mount();
  await signIn(user, '222222');
  await user.click(screen.getByRole('tab', { name: 'Sell' }));
  await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
  return { deps, user, aina, ben, mount };
}

describe('a new PIN for the person signed in', () => {
  it('locks the till, keeps the cart, and takes only the new PIN', async () => {
    const { deps, user, aina } = await start();
    await deps.db.staff.update(aina, { pin: await hashPin('444444', 1000) });
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Sell' })).toBeNull());
    await type(user, '222222');
    expect(await screen.findByText('Wrong PIN')).toBeInTheDocument();
    await signIn(user, '444444');
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    expect(await screen.findByRole('button', { name: /^Pay RM/ })).toHaveTextContent('4.50');
  }, 60_000);

  it('does not lock for the same PIN pulled again, or for someone else\u2019s new PIN', async () => {
    const { deps, aina, ben } = await start();
    const mine = (await deps.db.staff.get(aina))!;
    await deps.db.staff.put({ ...mine, name: 'Aina R', pin: { ...mine.pin } });
    await deps.db.staff.update(ben, { pin: await hashPin('555555', 1000) });
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.getByRole('tab', { name: 'Sell' })).toBeInTheDocument();
  }, 60_000);

  it('after the app restarts the PIN is asked for before anything can be sold', async () => {
    const { mount } = await start();
    cleanup();
    mount();
    expect(await screen.findByRole('heading', { name: 'Enter your PIN' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Sell' })).toBeNull();
  }, 60_000);
});
