import { useCallback, useEffect, useRef, useState } from 'react';
import { myInvites, setActiveShop, whoami, type Invitation, type Whoami } from '../services/auth';
import { billingEnabled, billingState } from '../services/billing';
import { followShopEdition } from '../services/edition';
import { resetExportSession } from '../services/exportData';
import { Button, errorBoxClass } from '../../ui';
import { useBoDeps } from './BoDepsContext';
import { FirstRun } from './screens/FirstRun';
import { ConfirmReport } from './screens/ConfirmReport';
import { Invitations } from './screens/Invitations';
import { NameShop } from './screens/NameShop';
import { SetPassword } from './screens/SetPassword';
import { SignIn } from './screens/SignIn';
import { ShopProvider, type ShopValue } from './ShopContext';
import { Shell } from './Shell';

type State =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'no-shop' }
  | { kind: 'first-run' }
  | { kind: 'not-owner' }
  | { kind: 'staff' }
  | { kind: 'owner'; who: Whoami }
  | { kind: 'error'; message: string };

const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'Cannot reach the server.');

/** What a fresh whoami means for the screen: owners and managers get the back office, staff the tablet. */
function stateFor(w: Whoami): State {
  if (w.role === 'device') return { kind: 'not-owner' };
  // Signed up (email confirmation on) or never invited: no shop at all, so name one.
  if (w.shops.length === 0) return { kind: 'no-shop' };
  // A shop's creator owns it but has no PIN row until first-run setup is done.
  if (w.role === 'owner' && !w.ownerExists) return { kind: 'first-run' };
  if (w.role === 'owner' || w.role === 'manager') return { kind: 'owner', who: w };
  if (w.role === 'staff') return { kind: 'staff' };
  return { kind: 'not-owner' };
}

export function App() {
  const deps = useBoDeps();
  const [state, setState] = useState<State>({ kind: 'loading' });
  // Set while the person who followed a reset link has not yet chosen a password.
  const [resetting, setResetting] = useState(deps.recovery === 'set');
  // The address of the person an email link signed in, until they say that it is them.
  const [linkedAs, setLinkedAs] = useState<string | null>(null);
  const linkChecked = useRef(false);
  const [invites, setInvites] = useState<Invitation[]>([]);
  // "Not now" holds for this visit; the invitation stays.
  const skipped = useRef(false);
  const [ownShop, setOwnShop] = useState(false);
  // Another window switched shop: what is on screen is the old one until reloaded.
  const [stale, setStale] = useState(false);
  useEffect(() => deps.gw.shop?.onChanged(() => setStale(true)), [deps]);
  /** Shows what a fresh whoami says, and tells the server which shop that is with every request from now on. */
  const show = useCallback(
    async (who: Whoami) => {
      const next = stateFor(who);
      deps.gw.shop?.set(next.kind === 'owner' ? who.shopId : null);
      setStale(false);
      await followShopEdition(deps, who);
      setState(next);
    },
    [deps],
  );

  const refresh = useCallback(async () => {
    try {
      if ((await deps.gw.auth.userId()) === null) {
        setState({ kind: 'signed-out' });
        return;
      }
      // A reset mark or token that Supabase did not accept is not a reset link: nobody's password may be changed from it.
      if (deps.recovery === 'set' && deps.gw.auth.recovered && !(await deps.gw.auth.recovered())) setResetting(false);
      if (deps.fromLink && !linkChecked.current && deps.gw.auth.email) {
        linkChecked.current = true;
        setLinkedAs(await deps.gw.auth.email());
      }
      // Invitations for this email are asked about first. If the lookup fails we stop: showing "Name your shop" now
      // could make an unrelated shop for someone who was invited.
      try {
        setInvites(skipped.current || deps.solo ? [] : await myInvites(deps));
      } catch (e) {
        setState({ kind: 'error', message: `Could not check your invitations (${messageOf(e)}). Try again.` });
        return;
      }
      const who = await whoami(deps);
      const onScreen = deps.gw.shop?.id();
      // Refreshing must not quietly swap the shop under an open form.
      if (onScreen && who.shopId !== onScreen && who.shops.some((s) => s.id === onScreen)) {
        setStale(true);
        return;
      }
      await show(who);
    } catch (e) {
      setState({ kind: 'error', message: messageOf(e) });
    }
  }, [deps, show]);

  // Windows of this browser tell each other which shop they are on; an older one reloads, or says so when something was typed.
  const shownShop = state.kind === 'owner' ? state.who.shopId : null;
  useEffect(() => {
    if (!shownShop || !deps.gw.shop || typeof BroadcastChannel === 'undefined') return;
    let typed = false;
    const onInput = () => {
      typed = true;
    };
    const onMove = () => {
      typed = false;
    };
    document.addEventListener('input', onInput, true);
    window.addEventListener('hashchange', onMove);
    const channel = new BroadcastChannel('tenzpos-shop');
    channel.onmessage = (e: MessageEvent) => {
      if (e.data === shownShop) return;
      if (typed) setStale(true);
      else window.location.reload();
    };
    channel.postMessage(shownShop);
    return () => {
      channel.close();
      document.removeEventListener('input', onInput, true);
      window.removeEventListener('hashchange', onMove);
    };
  }, [deps, shownShop]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signOut = useCallback(async () => {
    // Inside the counter there is no sign-in to return to.
    if (deps.solo) {
      deps.solo.exit();
      return;
    }
    try {
      await deps.gw.auth.signOut();
    } finally {
      window.location.hash = '';
      resetExportSession();
      deps.gw.shop?.set(null);
      setStale(false);
      setState({ kind: 'signed-out' });
    }
  }, [deps]);

  // One switch at a time. The screen keeps showing the old shop until set_active_shop AND a fresh whoami both
  // succeeded; otherwise the old shop is restored on the server too, so what is shown is what queries return.
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const busy = useRef(false);
  const switchShop = useCallback(
    async (shopId: string) => {
      if (busy.current) return;
      const before = state.kind === 'owner' ? state.who.shopId : null;
      busy.current = true;
      setSwitching(true);
      setSwitchError(null);
      let changed = false;
      try {
        await setActiveShop(deps, shopId);
        changed = true;
        const w = await whoami(deps);
        if (w.shopId !== shopId) throw new Error('The server did not switch shops.');
        await show(w);
      } catch (e) {
        setSwitchError(`Could not switch shop: ${messageOf(e)}`);
        if (changed && before) {
          try {
            await setActiveShop(deps, before);
          } catch {
            // The server may now be on the other shop while the screen shows this one: reload from the server.
            setState({ kind: 'error', message: 'Could not switch shop and could not go back. Try again.' });
          }
        }
      } finally {
        busy.current = false;
        setSwitching(false);
      }
    },
    [deps, show, state],
  );

  if (resetting && state.kind !== 'loading' && state.kind !== 'signed-out') {
    return <SetPassword onDone={() => setResetting(false)} />;
  }

  if (linkedAs !== null && state.kind !== 'loading' && state.kind !== 'signed-out') {
    return (
      <main className="mx-auto mt-24 max-w-sm p-4">
        <h1 className="text-xl font-bold tracking-tight">You followed a sign-in link</h1>
        <p className="mt-2 text-ink-2">{`You are now signed in as ${linkedAs}. If that is not you, sign out and type nothing here.`}</p>
        <Button variant="primary" onClick={() => setLinkedAs(null)} className="mt-4">
          {`Continue as ${linkedAs}`}
        </Button>
        <Button onClick={() => void signOut().then(() => setLinkedAs(null))} className="ml-2 mt-4">
          Sign out
        </Button>
      </main>
    );
  }

  if (deps.confirmReport) return <ConfirmReport token={deps.confirmReport} />;

  const signedIn = state.kind !== 'loading' && state.kind !== 'signed-out' && state.kind !== 'error';
  if (signedIn && invites.length > 0) {
    return (
      <Invitations
        invites={invites}
        onDone={() => void refresh()}
        onSkip={() => {
          skipped.current = true;
          setInvites([]);
        }}
        onSignOut={() => void signOut()}
      />
    );
  }
  if (signedIn && ownShop) {
    return (
      <NameShop
        onDone={() => {
          setOwnShop(false);
          // The new shop is the active one now.
          deps.gw.shop?.set(null);
          void refresh();
        }}
        onSignOut={() => {
          setOwnShop(false);
          void signOut();
        }}
      />
    );
  }
  const canMakeOwn = (who: Whoami) => !deps.solo && who.shops.length > 0 && who.shops.every((s) => s.joined);

  switch (state.kind) {
    case 'loading':
      return <p className="p-6 text-ink-2">Loading...</p>;
    case 'signed-out':
      return (
        <SignIn
          // A reset link that no longer signs anyone in has expired.
          notice={deps.recovery ? 'That link has expired or was already used. Choose "Forgot password?" to get a new one.' : undefined}
          onSignedIn={() => {
            setResetting(false);
            void refresh();
          }}
        />
      );
    case 'no-shop':
      return (
        <NameShop
          onDone={() => {
            deps.gw.shop?.set(null);
            void refresh();
          }}
          onSignOut={() => void signOut()}
        />
      );
    case 'first-run':
      return <FirstRun onDone={() => void refresh()} onSignOut={() => void signOut()} />;
    case 'owner': {
      const on = billingEnabled(deps);
      const value: ShopValue = {
        shopId: state.who.shopId,
        shopName: state.who.shopName,
        whoami: state.who,
        billingOn: on,
        readOnly: billingState(state.who, deps.now(), on).lapsed,
        refresh,
        role: state.who.role === 'owner' ? 'owner' : 'manager',
        switchShop,
        switching,
        switchError,
        ...(canMakeOwn(state.who) ? { newShop: () => setOwnShop(true) } : {}),
      };
      return (
        <ShopProvider value={value}>
          {stale ? (
            <div role="alert" className={`sticky top-0 z-50 m-2 flex items-center justify-between gap-3 ${errorBoxClass}`}>
              <span>You switched to another shop in another window.</span>
              <Button onClick={() => window.location.reload()}>Reload</Button>
            </div>
          ) : null}
          <Shell onSignOut={() => void signOut()} />
        </ShopProvider>
      );
    }
    case 'not-owner':
      return (
        <main className="mx-auto mt-24 max-w-sm p-4">
          <h1 className="text-xl font-bold tracking-tight">This login is not an owner</h1>
          <p className="mt-2 text-ink-2">Sign in with the owner&apos;s email and password.</p>
          <Button onClick={() => void signOut()} className="mt-4">
            Sign out
          </Button>
        </main>
      );
    case 'staff':
      return (
        <main className="mx-auto mt-24 max-w-sm p-4">
          <h1 className="text-xl font-bold tracking-tight">Use the tablet</h1>
          <p className="mt-2 text-ink-2">Your login is for selling at the counter. The back office is for the owner and managers.</p>
          {deps.solo ? null : (
            <Button onClick={() => setOwnShop(true)} className="mr-2 mt-4">
              Make my own shop
            </Button>
          )}
          <Button onClick={() => void signOut()} className="mt-4">
            Sign out
          </Button>
        </main>
      );
    case 'error':
      return (
        <main className="mx-auto mt-24 max-w-sm p-4">
          <p role="alert" className={errorBoxClass}>
            {state.message}
          </p>
          <Button onClick={() => void refresh()} className="mt-4">
            Try again
          </Button>
          <Button onClick={() => void signOut()} className="ml-2 mt-4">
            Sign out
          </Button>
        </main>
      );
  }
}
