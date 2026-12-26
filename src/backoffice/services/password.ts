import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

/** Where the link in the reset email brings the person back to, after the site's address. */
export const RESET_REDIRECT = '/backoffice.html?reset=1';
export const MIN_PASSWORD = 8;

export type Recovery = 'set' | 'expired';

/** Did the address carry someone's sign-in tokens (an email link)? Then the app says who it signed in as before going on. */
export function signedInByLink(hash: string): boolean {
  const h = new URLSearchParams(hash.replace(/^#\/?/, ''));
  return h.has('access_token') && h.get('type') !== 'recovery';
}

/**
 * Was the page opened from a password-reset link? Read BEFORE the Supabase client is made: it takes the tokens out of
 * the address. 'expired' is a link that was already used or is too old.
 */
export function recoveryFromUrl(search: string, hash: string): Recovery | undefined {
  const s = new URLSearchParams(search);
  const h = new URLSearchParams(hash.replace(/^#\/?/, ''));
  const marked = s.get('reset') === '1';
  if (marked && (h.has('error') || s.has('error'))) return 'expired';
  // The mark alone is not a link: anyone can type it into an open back office. A real link carries what Supabase put there,
  // and the app still waits for Supabase's own recovery event before it offers to set a password (auth.recovered).
  return h.get('type') === 'recovery' || (marked && s.has('code')) ? 'set' : undefined;
}

/**
 * Asks for a reset email. Only "the server cannot be reached" is reported: any other refusal (too many requests for one
 * address, a mail failure) happens only for addresses that exist, so saying it would tell who has an account.
 */
export async function requestPasswordReset(deps: BoDeps, email: string, origin: string): Promise<void> {
  const e = email.trim();
  if (e === '') throw new ValidationError('Enter your email');
  if (!deps.gw.auth.resetPassword) throw new ValidationError('Password reset is not available here.');
  try {
    await deps.gw.auth.resetPassword(e, `${origin}${RESET_REDIRECT}`);
  } catch (err) {
    if (err instanceof GatewayError && err.kind === 'network') throw new ValidationError('Cannot reach the server. Check your internet connection and try again.');
  }
}

/** Saves the new password for the person the reset link signed in. */
export async function setNewPassword(deps: BoDeps, password: string, again: string): Promise<void> {
  if (password.length < MIN_PASSWORD) throw new ValidationError(`Use at least ${MIN_PASSWORD} characters.`);
  if (password !== again) throw new ValidationError('The two passwords are not the same.');
  if (!deps.gw.auth.updatePassword) throw new ValidationError('Password reset is not available here.');
  try {
    await deps.gw.auth.updatePassword(password);
  } catch (err) {
    if (err instanceof GatewayError && err.kind === 'network') throw new ValidationError('Cannot reach the server. Try again.');
    throw new ValidationError(err instanceof Error && err.message ? err.message : 'The password could not be saved.');
  }
}
