// Google Drive on a computer: Google's own sign-in window, which comes back to /google.html with a pass for about an hour.
// None of Google's code runs in the page that holds the shop. The pass is kept in memory only.
import { DriveError, type TokenSource } from './drive';
import { CHANNEL, type Answer } from './googleAnswer';
import { SaidError } from './webStore';

export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const RETURN_PAGE = '/google.html';
const SIGN_IN = 'https://accounts.google.com/o/oauth2/v2/auth';
/** Not used in its last minute: a call could outlive it. */
const SPARE = 60_000;
const GIVE_UP = 5 * 60_000;

function signIn(clientId: string): Promise<Answer> {
  const state = crypto.randomUUID();
  const url = `${SIGN_IN}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${window.location.origin}${RETURN_PAGE}`,
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'false',
    state,
  })}`;
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(CHANNEL);
    const popup = window.open(url, 'tenzpos-google', 'popup,width=520,height=680');
    const end = (then: () => void) => {
      channel.close();
      clearTimeout(late);
      window.removeEventListener('focus', onFocus);
      then();
    };
    const closed = () => end(() => reject(new SaidError('Google Drive was not connected: the Google window was closed. Tap Google Drive to try again.')));
    // Back in this window with the other one gone, and no answer a moment later: it was closed.
    const onFocus = () => void setTimeout(() => popup?.closed && closed(), 1500);
    const late = setTimeout(closed, GIVE_UP);
    window.addEventListener('focus', onFocus);
    channel.onmessage = (e: MessageEvent<Answer>) => {
      if (e.data?.state === state) end(() => resolve(e.data));
    };
    if (!popup) end(() => reject(new SaidError('Your browser stopped the Google window. Allow pop-ups for this page, then tap again.')));
  });
}

export function webGoogle(clientId: string, ask: (clientId: string) => Promise<Answer> = signIn): TokenSource {
  let held: { token: string; until: number } | null = null;
  const good = () => held !== null && Date.now() < held.until - SPARE;
  return {
    /** Google gives a web page no lasting permission, so a tap is needed when the pass has run out. */
    get ready() {
      return good();
    },
    async get(interactive) {
      if (good() && held) return held.token;
      if (!interactive) throw new DriveError('sign-in', 'the pass has run out');
      const a = await ask(clientId);
      if (!a.token || !a.expiresIn) throw new SaidError('Google Drive was not connected. Tap Google Drive to try again.');
      if (!(a.scope ?? '').split(' ').includes(SCOPE)) throw new SaidError('TenzPOS may not save files in that Google Drive. Tap Google Drive again and tick the box that allows it.');
      held = { token: a.token, until: Date.now() + a.expiresIn * 1000 };
      return held.token;
    },
    async invalidate(token) {
      if (held?.token === token) held = null;
    },
  };
}
