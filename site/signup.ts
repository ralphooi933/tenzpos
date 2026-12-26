// Sign-up form logic, kept free of the DOM so it can be tested with a mocked client.
// Flow: validate -> Supabase Auth signUp (the shop name rides along in user_metadata.shop_name)
//       -> if a session came back, rpc create_shop_accepting (create_shop when self-hosted) -> caller redirects to the back office.
// With email confirmation on, there is no session yet: the back office reads user_metadata.shop_name after the owner
// confirms and signs in, and finishes the shop setup from it.

import { TERMS_REQUIRED, TERMS_VERSION } from '../src/shared/terms';

export type SignupInput = { email: string; password: string; shopName: string; acceptedTerms?: boolean };
export type SignupErrors = Partial<Record<keyof SignupInput, string>>;

type AuthError = { message: string; code?: string; status?: number };

export type SignupClient = {
  auth: {
    signUp(args: {
      email: string;
      password: string;
      options: { data: { shop_name: string; terms_version?: string; terms_accepted_at?: string } };
    }): Promise<{
      data: { session: unknown | null } | null;
      error: AuthError | null;
    }>;
  };
  rpc(fn: 'create_shop', args: { p_name: string }): PromiseLike<{ error: { message: string } | null }>;
  rpc(fn: 'create_shop_accepting', args: { p_name: string; p_terms_version: string }): PromiseLike<{ error: { message: string } | null }>;
};

export type SignupResult =
  | { status: 'invalid'; errors: SignupErrors }
  | { status: 'error'; message: string }
  | { status: 'confirm-email'; shopName: string }
  | { status: 'finish-setup'; signInUrl: string }
  | { status: 'done'; redirectTo: string };

export const BACKOFFICE_URL = '/backoffice.html';
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
export const SHOP_NAME_MIN = 2;
export const SHOP_NAME_MAX = 80;

// Generic copy only: a raw server message can say whether an address is registered or leak backend detail.
export const GENERIC_ERROR = "We couldn't create the account. Check the details or try again.";
export const NETWORK_ERROR = 'Could not reach the server. Check your internet and try again.';
export const WEAK_PASSWORD = `Choose a different password, ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Hosted sign-up needs the terms box ticked; a self-hosted copy (requireTerms false) has no box. */
export function validateSignup(input: SignupInput, requireTerms = true): SignupErrors {
  const errors: SignupErrors = {};
  if (!EMAIL.test(input.email.trim())) errors.email = 'Enter a valid email address.';
  if (input.password.length < PASSWORD_MIN) errors.password = `Use at least ${PASSWORD_MIN} characters.`;
  else if (input.password.length > PASSWORD_MAX) errors.password = `Use at most ${PASSWORD_MAX} characters.`;
  const name = input.shopName.trim();
  if (name.length < SHOP_NAME_MIN) errors.shopName = 'Enter your shop name.';
  else if (name.length > SHOP_NAME_MAX) errors.shopName = `Keep the shop name to ${SHOP_NAME_MAX} characters or fewer.`;
  if (requireTerms && input.acceptedTerms !== true) errors.acceptedTerms = TERMS_REQUIRED;
  return errors;
}

const isDuplicate = (e: AuthError) => e.code === 'user_already_exists' || e.code === 'email_exists' || /already (been )?registered/i.test(e.message);
const isWeakPassword = (e: AuthError) => e.code === 'weak_password';

export async function submitSignup(client: SignupClient, input: SignupInput, requireTerms = true): Promise<SignupResult> {
  const errors = validateSignup(input, requireTerms);
  if (Object.keys(errors).length > 0) return { status: 'invalid', errors };
  const shopName = input.shopName.trim();
  try {
    const { data, error } = await client.auth.signUp({
      email: input.email.trim(),
      password: input.password,
      // The acceptance also rides in user_metadata: with email confirmation on, the back office creates the shop later.
      options: { data: { shop_name: shopName, ...(requireTerms ? { terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() } : {}) } },
    });
    if (error) {
      // An address that already has an account must look exactly like a fresh sign-up that needs confirming.
      if (isDuplicate(error)) return { status: 'confirm-email', shopName };
      if (isWeakPassword(error)) return { status: 'invalid', errors: { password: WEAK_PASSWORD } };
      return { status: 'error', message: GENERIC_ERROR };
    }
    // No session means the project requires email confirmation first; the back office finishes the shop after sign-in.
    if (!data?.session) return { status: 'confirm-email', shopName };
    const { error: shopError } = requireTerms
      ? await client.rpc('create_shop_accepting', { p_name: shopName, p_terms_version: TERMS_VERSION })
      : await client.rpc('create_shop', { p_name: shopName });
    // Signed in but no shop yet: the back office can finish it from the session, so send the owner there.
    if (shopError) return { status: 'finish-setup', signInUrl: BACKOFFICE_URL };
    return { status: 'done', redirectTo: BACKOFFICE_URL };
  } catch {
    return { status: 'error', message: NETWORK_ERROR };
  }
}
