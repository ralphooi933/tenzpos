// "Move this shop to a server", one plain step at a time. Nothing on the tablet changes until the last button, so every
// step before it can be cancelled or simply closed. The counter is hidden while this screen is open, so nothing is sold
// while the shop is being copied.
import { useCallback, useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { PGlite } from '@electric-sql/pglite';
import type { Deps } from '../../counter/services/deps';
import { formatRM } from '../../domain';
import { Button, errorBoxClass } from '../../ui';
import { BackupStep } from '../BackupStep';
import type { BackupService } from '../backup/service';
import { useBackupStatus } from '../backup/ui/context';
import type { SoloShop } from '../shop';
import { noteLeft } from './afterSwitch';
import { localPhotos, sendPhotos, type PhotoProblem } from './photos';
import { addTabletLogin, cancelMove, claimSwitch, loadMove, notReady, pairTablet, saveMove, switchTablet, upload, type Difference, type TabletLogin } from './move';
import { MoveError, OFFLINE, supabaseServer, type Address, type MoveServer } from './server';
import { big, CopyStep, PhotosStep, ServerStep, SwitchStep, WhatStep, type Mismatch, type Progress } from './steps';

export interface MoveScreenProps {
  deps: Deps;
  db: PGlite;
  shop: SoloShop;
  backup: BackupService;
  /** Lets the latest sales reach the shop's records. */
  flush(): Promise<void>;
  /** Stops everything that writes, for the switch. Returns how to start it again. */
  hold(): Promise<() => void>;
  onClose(): void;
  /** The tablet has switched and photos are still to be sent: stop the counter underneath. */
  leaveCounter?(): void;
  /** After the switch: the app starts again, as a server tablet. */
  onSwitched(): void;
  /** TenzPOS's own server, when this build knows it. */
  hosted?: Address | null;
  makeServer?: (address: Address) => MoveServer;
  doSwitch?: typeof switchTablet;
}

const builtIn = (): Address | null => {
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  return url && anonKey ? { url, anonKey } : null;
};

/** A server's address as typed, tidied; null when it cannot be used. Only secure addresses, except on this device. */
export function cleanAddress(typed: string): string | null {
  const t = typed.trim();
  if (t === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^https?:\/\//i.test(t)) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if ((u.protocol !== 'https:' && !local) || u.username || u.password) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

const LABELS: Record<string, string> = {
  'sales.total_sen': 'Total of all sales',
  'sales.sst_sen': 'SST on sales',
  'sales.service_charge_sen': 'Service charge',
  'sales.voided': 'Voided sales',
  'sales.receipts': 'Receipt numbers and dates',
  'refunds.total_sen': 'Total of all refunds',
  'members.points': 'Members’ points',
  'members.credit_sen': 'Members’ store credit',
  'points_ledger.points': 'Points history',
  'credit_ledger.sen': 'Store credit history',
  'vouchers.used': 'Times vouchers were used',
  'orders.open': 'Open orders',
  'preorders.open': 'Open pre-orders',
  'deposits.held_sen': 'Deposits held',
  'cash.sen': 'Cash in and out',
};

export function describeDifference({ key, tablet, server }: Difference): string {
  const [kind, ...rest] = key.split('.');
  const name = rest.join('.');
  const label = LABELS[key]
    ?? (kind === 'rows' ? `Number of ${name.replace(/_/g, ' ')}`
      : kind === 'pay' ? `Sales paid by ${name}`
      : kind === 'refundpay' ? `Refunds paid by ${name}`
      : kind === 'stock' ? `Stock of ${name}`
      : kind === 'ingredient' ? `Amount of ${name}`
      : kind === 'receipt' ? `Last receipt number of ${name}`
      : key);
  if (key === 'sales.receipts') return `${label}: not the same`;
  const show = (v: number | string | null) => (v === null ? 'nothing' : typeof v === 'number' && (/_sen$|\.sen$/.test(key) || kind === 'pay' || kind === 'refundpay') ? formatRM(v) : String(v));
  return `${label}: this tablet has ${show(tablet)}, the server has ${show(server)}`;
}

type Step = 'what' | 'backup' | 'server' | 'copy' | 'switch' | 'photos';
export function MoveScreen(props: MoveScreenProps) {
  const { deps, db, shop, backup, flush, hold, onClose, onSwitched, makeServer = supabaseServer, doSwitch = switchTablet } = props;
  const hosted = props.hosted === undefined ? builtIn() : props.hosted;
  const move = useLiveQuery(async () => (await loadMove(deps)) ?? null, [deps]);
  const backupState = useBackupStatus(backup).state;
  const [step, setStep] = useState<Step>('what');
  const [own, setOwn] = useState(!hosted);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [server, setServer] = useState<MoveServer | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [mismatch, setMismatch] = useState<Mismatch | null>(null);
  const [newShop, setNewShop] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [login, setLogin] = useState<TabletLogin>({ email: '', password: '' });
  const [moved, setMoved] = useState<{ at: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [extra, setExtra] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [photos, setPhotos] = useState<PhotoProblem | null>(null);
  /** After the switch: what is still not on the server. */
  const [unsent, setUnsent] = useState<PhotoProblem | null>(null);
  const [skipped, setSkipped] = useState<number | null>(null);
  const [leave, setLeave] = useState(false);
  const [stopper] = useState<{ current: AbortController | null }>({ current: null });

  // The owner does not stay signed in once this screen is left (or another account is used on it).
  useEffect(() => () => void server?.signOut().catch(() => undefined), [server]);

  // What was typed before the app was closed is still there, except the password.
  useEffect(() => {
    void loadMove(deps).then((m) => {
      if (!m) return;
      if (m.url && m.url !== hosted?.url) {
        setOwn(true);
        setUrl(m.url);
        setKey(m.anonKey ?? '');
      }
      setEmail((e) => e || (m.email ?? ''));
    });
  }, [deps, hosted?.url]);

  const run = useCallback(async (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await job();
    } catch (e) {
      console.error(e);
      setError(e instanceof MoveError ? e.message.replace(/^rejected: /, 'The server said: ') : 'That did not work. Tap the button again. Nothing on this tablet has changed.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }, []);

  if (move === undefined) return null;

  const backedUp = !!move && !!backupState?.lastGoodAt && backupState.lastGoodAt >= move.startedAt;

  const begin = () =>
    run(async () => {
      await saveMove(deps, {});
      setStep('backup');
    });

  const connect = (create: boolean) =>
    run(async () => {
      const address: Address | null = own ? (cleanAddress(url) && key.trim() ? { url: cleanAddress(url)!, anonKey: key.trim() } : null) : hosted;
      if (!address) throw new MoveError('Type your server’s address (it starts with https://) and its public (anon) key.');
      if (!email.trim() || password.length < 8) throw new MoveError('Type your email and a password of 8 or more letters or numbers.');
      const next = makeServer(address);
      if (create) {
        if (!(await next.signUp(email.trim(), password))) {
          setNotice('We sent you an email. Open the link in it, then come back here and tap Sign in.');
          return;
        }
      } else {
        await next.signIn(email.trim(), password);
      }
      await saveMove(deps, { url: address.url, anonKey: address.anonKey, email: email.trim() });
      setPassword('');
      setServer(next);
      setStep('copy');
    });

  const copy = (fresh: boolean, replace = false, withoutPhotos = false) =>
    run(async () => {
      stopper.current = new AbortController();
      setMismatch(null);
      const without = withoutPhotos ? (photos?.left ?? 0) : null;
      setPhotos(null);
      await flush();
      const result = await upload({
        deps, db, shop, server: server!, acceptedTerms: agreed, fresh, replace, withoutPhotos, signal: stopper.current.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      setMoved(!result.ok && result.moved ? result.moved : null);
      if (!result.ok && result.photos) {
        setPhotos(result.photos);
        setLeave(false);
        return;
      }
      if (result.ok) {
        setSkipped(without);
        setNewShop(result.shopId);
        setExtra(!!result.replacement);
        setWarnings(result.warnings ?? []);
        setStep('switch');
      } else if (!result.moved) {
        setMismatch({
          lines: result.differences?.map(describeDifference) ?? [result.problem ?? 'The server could not check the copy.'],
          outdated: !!result.outdated,
        });
      }
    });

  const switchOver = () =>
    run(async () => {
      await flush();
      const why = await notReady(deps);
      if (why) throw new MoveError(why);
      // Said before anything is changed on the server: if another tablet got there first, this one stops here.
      const deviceId = await claimSwitch(deps, server!, newShop!, extra);
      let tablet: TabletLogin;
      try {
        if (manual) {
          if (!login.email.trim() || !login.password) throw new MoveError('Type the email and password of the tablet’s login.');
          tablet = await addTabletLogin(server!, newShop!, { email: login.email.trim(), password: login.password }, deviceId);
        } else {
          tablet = await pairTablet(server!, newShop!, fetch, deviceId);
        }
      } catch (e) {
        if (!manual && !(e instanceof MoveError && e.message === OFFLINE)) setManual(true);
        throw e;
      }
      // A last look: what is copied must still be what is on the tablet. (An extra tablet starts from the server's records.)
      if (!extra) {
        const check = await upload({ deps, db, shop, server: server!, acceptedTerms: agreed, withoutPhotos: skipped !== null });
        if (!check.ok) {
          setPhotos(check.photos ?? null);
          setMoved(check.moved ?? null);
          setMismatch(check.moved || check.photos ? null : { lines: check.differences?.map(describeDifference) ?? [check.problem ?? ''], outdated: !!check.outdated });
          setStep('copy');
          return;
        }
      }
      const resume = await hold();
      try {
        await doSwitch({ deps, db, shop, address: server!.address, newShopId: newShop!, login: tablet, deviceId });
      } catch (e) {
        resume();
        throw e;
      }
      // Photos go now, while the owner is still signed in. Left out on purpose, or none: straight to the counter.
      if (skipped !== null || !(await localPhotos(db, shop.shopId).catch(() => null))?.ids.length) return onSwitched();
      props.leaveCounter?.();
      setStep('photos');
      await sendAfter();
    });

  /** The tablet has switched: whatever happens here, nothing is lost, and Settings offers the rest later. */
  async function sendAfter() {
    stopper.current = new AbortController();
    setUnsent(null);
    let problem: PhotoProblem | null;
    try {
      problem = await sendPhotos({
        db, shopId: shop.shopId, newShopId: newShop!, server: server!, signal: stopper.current.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      await noteLeft(deps.db, problem);
    } catch (e) {
      console.error(e);
      problem = { left: (await localPhotos(db, shop.shopId)).ids.length, problem: 'The photos could not be sent.' };
    }
    setProgress(null);
    if (problem) setUnsent(problem);
    else onSwitched();
  }

  const cancel = () =>
    run(async () => {
      stopper.current?.abort();
      await cancelMove(deps, server);
      onClose();
    });

  const title: Record<Step, string> = {
    what: 'Move this shop to a server',
    backup: 'First, make a backup',
    server: 'Sign in on the server',
    copy: 'Copy your shop',
    switch: 'Switch this tablet',
    photos: 'Sending your photos',
  };
  const number = (['what', 'backup', 'server', 'copy', 'switch'] as Step[]).indexOf(step) + 1;

  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-canvas p-6 text-ink">
      <main className="mx-auto flex w-full max-w-xl flex-col gap-4">
        {number > 0 && <p className="text-center text-lg text-ink-2">{`Step ${number} of 5`}</p>}
        <h1 className="text-center text-3xl font-bold">{title[step]}</h1>

        {step === 'what' && <WhatStep unfinished={!!move?.finishing} busy={busy} onStart={() => void begin()} />}

        {step === 'backup' && (
          <div className="space-y-4 text-lg">
            <p>A backup is your safety net. Make one now, even if you made one before.</p>
            {backedUp ? <p role="status" className="font-semibold text-live">Backup made ✓</p> : <BackupStep />}
            <Button variant="primary" className={`${big} w-full`} disabled={!backedUp || busy} onClick={() => setStep('server')}>Next</Button>
          </div>
        )}

        {step === 'server' && (
          <ServerStep
            hosted={!!hosted} own={own} setOwn={setOwn} url={url} setUrl={setUrl} anonKey={key} setAnonKey={setKey}
            email={email} setEmail={setEmail} password={password} setPassword={setPassword} busy={busy}
            onConnect={(create) => void connect(create)}
          />
        )}

        {step === 'copy' && (
          <CopyStep
            agreed={agreed} setAgreed={setAgreed} busy={busy} progress={progress} mismatch={mismatch} photos={photos}
            leave={leave} setLeave={setLeave} moved={moved} confirmed={confirmed} setConfirmed={setConfirmed}
            onCopy={(fresh, replace, withoutPhotos) => void copy(fresh, replace, withoutPhotos)}
          />
        )}

        {step === 'switch' && (
          <SwitchStep extra={extra} skipped={skipped} warnings={warnings} manual={manual} login={login} setLogin={setLogin} busy={busy} onSwitch={() => void switchOver()} />
        )}

        {step === 'photos' && (
          <PhotosStep progress={progress} unsent={unsent} onRetry={() => void sendAfter()} onDone={onSwitched} onStop={() => stopper.current?.abort()} />
        )}

        {notice && <p role="status" className="rounded-xl border border-line p-3 text-lg">{notice}</p>}
        <p role="alert" className={`min-h-6 text-lg ${error ? errorBoxClass : ''}`}>{error}</p>
        {step === 'photos' ? null : busy && progress ? (
          <Button className="min-h-12" onClick={() => stopper.current?.abort()}>Stop copying</Button>
        ) : (
          <Button className="min-h-12" disabled={busy} onClick={() => void cancel()}>Cancel the move and go back to selling</Button>
        )}
      </main>
    </div>
  );
}
