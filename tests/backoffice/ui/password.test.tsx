// Forgot password: ask for a link, then set a new password from it. Nothing on the way says whether an email has an account.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayError, type Gateway } from '../../../src/backoffice/data/gateway';
import type { BoDeps } from '../../../src/backoffice/deps';
import { recoveryFromUrl, RESET_REDIRECT, signedInByLink } from '../../../src/backoffice/services/password';
import { App } from '../../../src/backoffice/ui/App';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { SignIn } from '../../../src/backoffice/ui/screens/SignIn';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

const calls: string[] = [];
function deps(over: { userId?: string | null; recovery?: 'set' | 'expired'; fail?: () => never; updateFail?: () => never } = {}): BoDeps {
  calls.length = 0;
  const gw = {
    rpc: async () => ({ role: 'none', shops: [] }),
    auth: {
      signIn: async () => undefined,
      signOut: async () => void calls.push('signOut'),
      userId: async () => (over.userId === undefined ? null : over.userId),
      resetPassword: async (email: string, to: string) => {
        calls.push(`reset:${email}:${to}`);
        over.fail?.();
      },
      updatePassword: async (p: string) => {
        over.updateFail?.();
        calls.push(`update:${p}`);
      },
    },
  } as unknown as Gateway;
  return { gw, now: () => new Date(), newId: () => 'x', recovery: over.recovery };
}
const show = (d: BoDeps, ui = <App />) => render(<BoDepsProvider deps={d}>{ui}</BoDepsProvider>);
const SENT = 'If that email has a TenzPOS account, we have sent it a link to set a new password.';

async function askForLink(email: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Forgot password?' }));
  await user.type(screen.getByLabelText('Email'), email);
  await user.click(screen.getByRole('button', { name: 'Send the link' }));
}

describe('forgot password', () => {
  it('sends the link back to this page and says the same thing for every email', async () => {
    show(deps(), <SignIn onSignedIn={() => {}} />);
    await askForLink(' owner@shop.test ');
    expect(await screen.findByRole('status')).toHaveTextContent(SENT);
    expect(calls).toEqual([`reset:owner@shop.test:${window.location.origin}${RESET_REDIRECT}`]);
  });

  it('says the same when the server refuses (a refusal would tell who has an account)', async () => {
    show(deps({ fail: () => { throw new GatewayError('auth', 'For security purposes, you can only request this after 30 seconds'); } }), <SignIn onSignedIn={() => {}} />);
    await askForLink('a@b.test');
    expect(await screen.findByRole('status')).toHaveTextContent(SENT);
    expect(screen.queryByText(/security purposes/)).toBeNull();
  });

  it('says so when the server cannot be reached', async () => {
    show(deps({ fail: () => { throw new GatewayError('network', 'fetch failed'); } }), <SignIn onSignedIn={() => {}} />);
    await askForLink('a@b.test');
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the server');
  });
});

describe('set a new password', () => {
  it('reads the reset link', () => {
    expect(recoveryFromUrl('?reset=1', '#access_token=a&type=recovery')).toBe('set');
    expect(recoveryFromUrl('', '#access_token=a&type=recovery')).toBe('set');
    expect(recoveryFromUrl('?reset=1&code=abc', '')).toBe('set');
    expect(recoveryFromUrl('?reset=1', '#error=access_denied&error_code=otp_expired')).toBe('expired');
    expect(recoveryFromUrl('', '#access_token=a&type=signup')).toBeUndefined();
    expect(recoveryFromUrl('?billing=success', '#/billing')).toBeUndefined();
  });

  it('asks for the password twice, saves it, and takes the reset mark off the address', async () => {
    window.history.replaceState(null, '', '/backoffice.html?reset=1');
    const user = userEvent.setup();
    show(deps({ userId: 'u1', recovery: 'set' }));
    await user.type(await screen.findByLabelText('New password'), 'long enough 1');
    await user.type(screen.getByLabelText('New password again'), 'different');
    await user.click(screen.getByRole('button', { name: 'Save new password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('The two passwords are not the same.');
    await user.clear(screen.getByLabelText('New password again'));
    await user.type(screen.getByLabelText('New password again'), 'long enough 1');
    await user.click(screen.getByRole('button', { name: 'Save new password' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Your password has been changed.');
    expect(calls).toEqual(['update:long enough 1']);
    expect(window.location.search).toBe('');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('heading', { name: /Name your shop/i })).toBeInTheDocument();
  });

  it('refuses a short password before asking the server', async () => {
    const user = userEvent.setup();
    show(deps({ userId: 'u1', recovery: 'set' }));
    await user.type(await screen.findByLabelText('New password'), 'short');
    await user.type(screen.getByLabelText('New password again'), 'short');
    await user.click(screen.getByRole('button', { name: 'Save new password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('at least 8 characters');
    expect(calls).toEqual([]);
  });

  it('a used or old link says so on the sign-in screen', async () => {
    show(deps({ recovery: 'expired' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That link has expired or was already used.');
    expect(screen.getByRole('button', { name: 'Forgot password?' })).toBeInTheDocument();
  });
});

describe('links that sign someone in', () => {
  const withAuth = (over: Parameters<typeof deps>[0], auth: Record<string, unknown>, fromLink = false): BoDeps => {
    const d = deps(over);
    return { ...d, fromLink, gw: { ...d.gw, auth: { ...d.gw.auth, ...auth } } };
  };

  it('a made-up recovery address changes nobody\'s password: Supabase must say it was a reset link', async () => {
    expect(recoveryFromUrl('?reset=1', '')).toBeUndefined();
    show(withAuth({ userId: 'u1', recovery: 'set' }, { recovered: async () => false }));
    expect(await screen.findByRole('heading', { name: /Name your shop/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).toBeNull();
  });

  it('a sign-in link says whose account it signed in before anything else', async () => {
    expect(signedInByLink('#access_token=a&type=signup')).toBe(true);
    expect(signedInByLink('#access_token=a&type=recovery')).toBe(false);
    expect(signedInByLink('#/billing')).toBe(false);
    const user = userEvent.setup();
    show(withAuth({ userId: 'u1' }, { email: async () => 'other@person.test' }, true));
    expect(await screen.findByText(/signed in as other@person.test/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Name your shop/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue as other@person.test' }));
    expect(await screen.findByRole('heading', { name: /Name your shop/i })).toBeInTheDocument();
  });
});
