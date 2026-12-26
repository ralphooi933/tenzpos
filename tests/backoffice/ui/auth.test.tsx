import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../../src/shared/terms';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../../src/backoffice/ui/App';
import { addUser, sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner, emailOf, renderBo, testBoDeps } from '../helpers';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('back office sign-in and first run', () => {
  let db: PGlite;
  const server = sharedServer();
  beforeEach(() => {
    db = server();
  });

  async function signIn(user: ReturnType<typeof userEvent.setup>, email: string, password = 'pw') {
    await user.type(await screen.findByLabelText('Email'), email);
    await user.type(screen.getByLabelText('Password'), password);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
  }

  it('shows "Sign-in failed" for a wrong password', async () => {
    const owner = await bootOwner(db);
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, owner.email, 'wrong');
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in failed');
  });

  it('takes an owner to the shell, and sign out returns to sign-in', async () => {
    const owner = await bootOwner(db);
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, owner.email);
    expect(await screen.findByRole('navigation')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(await deps.gw.auth.userId()).toBeNull();
  });

  it('resumes a signed-in session on load', async () => {
    const owner = await bootOwner(db);
    renderBo(<App />, owner.deps);
    expect(await screen.findByRole('navigation')).toBeInTheDocument();
  });

  it('walks a fresh user through first-run setup and lands on the shell', async () => {
    const fresh = await addFreshUser(db);
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, fresh.email);
    expect(await screen.findByRole('heading', { name: 'Set up the owner' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 digits)'), '123456');
    await user.type(screen.getByLabelText('Repeat the PIN'), '123457');
    await user.click(screen.getByRole('button', { name: 'Create owner' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/i);
    expect((await db.query('select 1 from staff')).rows).toHaveLength(0);

    await user.clear(screen.getByLabelText('Repeat the PIN'));
    await user.type(screen.getByLabelText('Repeat the PIN'), '123456');
    await user.click(screen.getByRole('button', { name: 'Create owner' }));
    expect(await screen.findByRole('navigation')).toBeInTheDocument();
    const staff = await db.query<{ name: string; role: string }>('select name, role from staff');
    expect(staff.rows).toEqual([{ name: 'Aina', role: 'owner' }]);
  });

  it('asks an account with no shop to name one, then goes on to owner setup', async () => {
    const stranger = await addFreshUser(db, false);
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, stranger.email);
    expect(await screen.findByRole('heading', { name: 'Name your shop' })).toBeInTheDocument();
    // Hosted: no shop without agreeing to the terms.
    expect(screen.getByRole('button', { name: 'Create shop' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /Terms of Service/ }));
    await user.click(screen.getByRole('button', { name: 'Create shop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/shop name/i);
    expect((await db.query('select 1 from shop_members')).rows).toHaveLength(0);
    await user.type(screen.getByLabelText('Shop name'), 'Kopi Corner');
    await user.click(screen.getByRole('button', { name: 'Create shop' }));
    expect(await screen.findByRole('heading', { name: 'Set up the owner' })).toBeInTheDocument();
    expect((await db.query('select name, plan, plan_status from shops where name = $1', ['Kopi Corner'])).rows).toEqual([
      { name: 'Kopi Corner', plan: 'trial', plan_status: 'trialing' },
    ]);
    expect((await db.query('select 1 from shops where name = $1 and terms_version = $2 and terms_accepted_at is not null', ['Kopi Corner', TERMS_VERSION])).rows).toHaveLength(1);
  });

  it('refuses a PIN that is not six digits without calling the server', async () => {
    const fresh = await addFreshUser(db);
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, fresh.email);
    await user.type(await screen.findByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 digits)'), '1234');
    await user.type(screen.getByLabelText('Repeat the PIN'), '1234');
    await user.click(screen.getByRole('button', { name: 'Create owner' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/six digits/i);
    expect((await db.query('select 1 from staff')).rows).toHaveLength(0);
  });

  it('tells a device login it is not an owner', async () => {
    await bootOwner(db);
    const device = await addUser(db, 'device', 'T1');
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, await emailOf(db, device));
    expect(await screen.findByText(/not an owner/i)).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument());
  });
});
