// What Google's sign-in window and the shop's window say to each other. Small: the return page loads nothing else.
export const CHANNEL = 'tenzpos-google';

export interface Answer {
  state: string;
  token?: string;
  /** Seconds. */
  expiresIn?: number;
  scope?: string;
  error?: string;
}

/** What Google put behind the "#" of the return page. */
export function readAnswer(hash: string): Answer | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const state = p.get('state');
  if (!state) return null;
  const token = p.get('access_token');
  return token
    ? { state, token, expiresIn: Number(p.get('expires_in') ?? 0), scope: p.get('scope') ?? '' }
    : { state, error: p.get('error') ?? 'none' };
}
