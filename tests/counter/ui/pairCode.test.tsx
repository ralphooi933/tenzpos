// A new tablet pairs with the code from the back office instead of a typed email and password.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redeemPairingCode } from '../../../src/counter/sync/pair';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { BindForm } from '../../../src/counter/ui/screens/SyncSettings';
import { testDeps } from '../helpers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('redeeming a pairing code', () => {
  it('asks the device-pair function with the anon key and returns the login', async () => {
    const fetch = answer(200, { email: 'tablet-1@d', password: 'pw', deviceId: 'T2', shopName: 'Kedai' });
    const got = await redeemPairingCode('https://p.supabase.co/', 'anon', 'abcd-efgh', fetch as unknown as typeof globalThis.fetch);
    expect(got).toEqual({ email: 'tablet-1@d', password: 'pw', deviceId: 'T2', shopName: 'Kedai' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://p.supabase.co/functions/v1/device-pair');
    expect(init.headers).toMatchObject({ apikey: 'anon', authorization: 'Bearer anon' });
    expect(JSON.parse(init.body as string)).toEqual({ action: 'redeem', code: 'abcd-efgh' });
  });

  it('passes on the server sentence, and says when there is no connection', async () => {
    await expect(redeemPairingCode('https://p', 'a', 'x', answer(400, { error: 'That code is wrong.' }) as never)).rejects.toThrow('That code is wrong.');
    await expect(redeemPairingCode('https://p', 'a', 'x', (async () => { throw new TypeError('fetch'); }) as never)).rejects.toThrow('Cannot reach the server');
  });

  it('the bind form pairs with the code: it redeems, then binds with what it got', async () => {
    vi.stubGlobal('fetch', answer(200, { email: 'tablet-1@d', password: 'secret-pw', deviceId: 'T2', shopName: 'Kedai' }));
    const user = userEvent.setup();
    render(
      <DepsProvider deps={testDeps()}>
        <BindForm />
      </DepsProvider>,
    );
    const pair = screen.getByRole('button', { name: 'Pair with code' });
    expect(pair).toBeDisabled();
    await user.type(screen.getByLabelText('Server URL'), 'https://p.supabase.co');
    await user.type(screen.getByLabelText('Anon key'), 'anon');
    await user.type(screen.getByLabelText('Pairing code'), 'ABCD-EFGH');
    await user.click(pair);
    // No sync provider here, so binding itself fails; the login must stay in the form to try again with.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText('Device email')).toHaveValue('tablet-1@d');
    expect(screen.getByLabelText('Password')).toHaveValue('secret-pw');
    expect(screen.getByRole('button', { name: 'Bind device' })).toBeEnabled();
  });
});
