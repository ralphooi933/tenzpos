import { describe, expect, it, vi } from 'vitest';
import { GENERIC_ERROR, NETWORK_ERROR, submitSignup, validateSignup, type SignupClient } from '../../site/signup';
import { TERMS_REQUIRED, TERMS_VERSION } from '../../src/shared/terms';

const good = { email: 'owner@shop.my', password: 'longenough1', shopName: ' Kopi Corner ', acceptedTerms: true };

function mockClient(over: { session?: unknown; signUpError?: string; signUpCode?: string; rpcError?: string } = {}) {
  const signUp = vi.fn(async (_args: unknown) => ({
    data: { session: 'session' in over ? over.session : { access_token: 'x' } },
    error: over.signUpError ? { message: over.signUpError, code: over.signUpCode } : null,
  }));
  const rpc = vi.fn(async () => ({ error: over.rpcError ? { message: over.rpcError } : null }));
  return { client: { auth: { signUp }, rpc } as unknown as SignupClient, signUp, rpc };
}

describe('validateSignup', () => {
  it('accepts good input', () => expect(validateSignup(good)).toEqual({}));
  it('flags each bad field', () => {
    expect(Object.keys(validateSignup({ email: 'nope', password: 'short', shopName: ' ' })).sort()).toEqual([
      'acceptedTerms',
      'email',
      'password',
      'shopName',
    ]);
  });
});

describe('validateSignup limits', () => {
  it('accepts 8 and 128 character passwords and rejects 7 and 129', () => {
    expect(validateSignup({ ...good, password: 'a'.repeat(8) })).toEqual({});
    expect(validateSignup({ ...good, password: 'a'.repeat(128) })).toEqual({});
    expect(validateSignup({ ...good, password: 'a'.repeat(7) }).password).toBeTruthy();
    expect(validateSignup({ ...good, password: 'a'.repeat(129) }).password).toBeTruthy();
  });
});

describe('submitSignup', () => {
  it('does not call the server when invalid', async () => {
    const { client, signUp } = mockClient();
    const r = await submitSignup(client, { ...good, email: 'x' });
    expect(r.status).toBe('invalid');
    expect(signUp).not.toHaveBeenCalled();
  });
  it('signs up with the shop name in user_metadata, creates the shop with the trimmed name and redirects', async () => {
    const { client, signUp, rpc } = mockClient();
    const r = await submitSignup(client, good);
    expect(signUp).toHaveBeenCalledWith({
      email: 'owner@shop.my',
      password: 'longenough1',
      options: { data: { shop_name: 'Kopi Corner', terms_version: TERMS_VERSION, terms_accepted_at: expect.any(String) } },
    });
    expect(rpc).toHaveBeenCalledWith('create_shop_accepting', { p_name: 'Kopi Corner', p_terms_version: TERMS_VERSION });
    expect(r).toEqual({ status: 'done', redirectTo: '/backoffice.html' });
  });
  it('asks for email confirmation, carrying the shop name, when no session comes back', async () => {
    const { client, rpc } = mockClient({ session: null });
    expect(await submitSignup(client, good)).toEqual({ status: 'confirm-email', shopName: 'Kopi Corner' });
    expect(rpc).not.toHaveBeenCalled();
  });
  it('shows a duplicate email exactly like the confirm-email path', async () => {
    const fresh = await submitSignup(mockClient({ session: null }).client, good);
    for (const over of [
      { signUpError: 'User already registered' },
      { signUpError: 'x', signUpCode: 'user_already_exists' },
      { signUpError: 'x', signUpCode: 'email_exists' },
    ]) {
      expect(await submitSignup(mockClient(over).client, good)).toEqual(fresh);
    }
  });
  it('maps other auth errors to generic copy, never the server text', async () => {
    const r = await submitSignup(mockClient({ signUpError: 'database error saving new user' }).client, good);
    expect(r).toEqual({ status: 'error', message: GENERIC_ERROR });
    expect(JSON.stringify(r)).not.toMatch(/database/i);
  });
  it('turns a weak-password rejection into field feedback', async () => {
    const r = await submitSignup(mockClient({ signUpError: 'Password is known to be weak', signUpCode: 'weak_password' }).client, good);
    expect(r).toEqual({ status: 'invalid', errors: { password: expect.any(String) } });
  });
  it('sends the owner to the back office to finish setup when the shop could not be created', async () => {
    const r = await submitSignup(mockClient({ rpcError: 'boom' }).client, good);
    expect(r).toEqual({ status: 'finish-setup', signInUrl: '/backoffice.html' });
    expect(JSON.stringify(r)).not.toContain('boom');
  });
  it('turns a thrown network error into a friendly message', async () => {
    const client = { auth: { signUp: async () => { throw new Error('net'); } }, rpc: vi.fn() } as unknown as SignupClient;
    expect(await submitSignup(client, good)).toEqual({ status: 'error', message: NETWORK_ERROR });
  });
});

describe('agreement to the terms', () => {
  it('cannot submit without the box ticked: nothing reaches the server', async () => {
    for (const acceptedTerms of [false, undefined]) {
      const { client, signUp, rpc } = mockClient();
      expect(await submitSignup(client, { ...good, acceptedTerms })).toEqual({ status: 'invalid', errors: { acceptedTerms: TERMS_REQUIRED } });
      expect(signUp).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    }
  });
  it('self-hosted has no box: plain create_shop and no acceptance stored', async () => {
    const { client, signUp, rpc } = mockClient();
    expect((await submitSignup(client, { ...good, acceptedTerms: undefined }, false)).status).toBe('done');
    expect(signUp).toHaveBeenCalledWith({ email: 'owner@shop.my', password: 'longenough1', options: { data: { shop_name: 'Kopi Corner' } } });
    expect(rpc).toHaveBeenCalledWith('create_shop', { p_name: 'Kopi Corner' });
  });
});
