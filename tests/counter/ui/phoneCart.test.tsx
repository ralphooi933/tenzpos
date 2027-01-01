import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { grantManager, testDeps } from '../helpers';

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }));
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('on a phone, the cart opens over the menu and closes again when it is empty', async () => {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  render(<DepsProvider deps={deps}><App /></DepsProvider>);
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));

  const cart = await screen.findByTestId('cart');
  expect(cart).toHaveClass('max-sm:hidden');
  const item = await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ });
  await user.click(item);
  await user.click(item);

  await user.click(await screen.findByRole('button', { name: /2 items\s*View cart · RM 9\.00/ }));
  expect(cart).not.toHaveClass('max-sm:hidden');
  await user.click(within(cart).getByRole('button', { name: 'Menu' }));
  expect(cart).toHaveClass('max-sm:hidden');

  await user.click(screen.getByRole('button', { name: /View cart/ }));
  await user.click(within(cart).getByRole('button', { name: 'Clear' }));
  await waitFor(() => expect(cart).toHaveClass('max-sm:hidden'));
});
