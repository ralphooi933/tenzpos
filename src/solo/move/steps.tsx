// The screens of "Move this shop to a server", one for each step. They only show and ask: MoveScreen holds the state and does
// the work.
import type { FormEvent } from 'react';
import { TERMS_REQUIRED } from '../../shared/terms';
import { Button, errorBoxClass, inputClass } from '../../ui';
import type { TabletLogin } from './move';
import type { PhotoProblem } from './photos';

export const big = 'min-h-14 text-xl font-semibold';

export interface Progress {
  done: number;
  total: number;
}

export interface Mismatch {
  lines: string[];
  outdated: boolean;
}

const movedOn = (at: string) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kuala_Lumpur' });

function Field({ label, value, onChange, type = 'text' }: { label: string; value: string; onChange: (v: string) => void; type?: string }) {
  return (
    <label className="block text-lg font-semibold">
      {label}
      <input
        className={`${inputClass} mt-1 min-h-14 w-full text-xl font-normal`}
        type={type}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function Bar({ label, progress }: { label: string; progress: Progress }) {
  return (
    <div role="status">
      <p>{`${label}… ${progress.done} of ${progress.total}`}</p>
      <progress className="w-full" value={progress.done} max={progress.total || 1} />
    </div>
  );
}

export function WhatStep({ unfinished, busy, onStart }: { unfinished: boolean; busy: boolean; onStart: () => void }) {
  return (
    <div className="space-y-4 text-lg">
      {unfinished && (
        <p role="status" className="rounded-xl border border-warn p-3 font-semibold">
          A move was started and not finished. This tablet still works as before. Sign in again to finish it, or go back to selling.
        </p>
      )}
      <p>Your whole shop (menu, staff, members, stock and all past sales) is copied to a server. Then this tablet works with the server, and you can add more tablets and open the back office from a computer.</p>
      <ul className="list-disc space-y-1 pl-6">
        <li>You need the internet while moving.</li>
        <li>Selling pauses while this screen is open.</li>
        <li>Nothing on this tablet changes until the very last button. You can stop at any step before it.</li>
        <li>Your records stay on this tablet too, until you choose to remove them.</li>
      </ul>
      <p className="text-ink-2">TenzPOS online is a paid service. A server you run yourself has no TenzPOS fee.</p>
      <Button variant="primary" className={`${big} w-full`} disabled={busy} onClick={onStart}>Start</Button>
    </div>
  );
}

export function ServerStep({ hosted, own, setOwn, url, setUrl, anonKey, setAnonKey, email, setEmail, password, setPassword, busy, onConnect }: {
  /** This build knows TenzPOS's own server. */
  hosted: boolean;
  own: boolean;
  setOwn: (v: boolean) => void;
  url: string;
  setUrl: (v: string) => void;
  anonKey: string;
  setAnonKey: (v: string) => void;
  email: string;
  setEmail: (v: string) => void;
  password: string;
  setPassword: (v: string) => void;
  busy: boolean;
  onConnect: (create: boolean) => void;
}) {
  return (
    <form
      aria-label="Sign in on the server"
      className="space-y-4 text-lg"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onConnect(false);
      }}
    >
      {hosted && (
        <div className="flex gap-3">
          <Button aria-pressed={!own} variant={own ? 'secondary' : 'primary'} className="min-h-14 flex-1" onClick={() => setOwn(false)}>TenzPOS online</Button>
          <Button aria-pressed={own} variant={own ? 'primary' : 'secondary'} className="min-h-14 flex-1" onClick={() => setOwn(true)}>My own server</Button>
        </div>
      )}
      {own && (
        <>
          <p className="text-ink-2">Ask whoever set up your server for these two.</p>
          <Field label="Server address" value={url} onChange={setUrl} type="url" />
          <Field label="Server public (anon) key" value={anonKey} onChange={setAnonKey} />
        </>
      )}
      <Field label="Your email" value={email} onChange={setEmail} type="email" />
      <Field label="Password (8 or more)" value={password} onChange={setPassword} type="password" />
      <Button type="submit" variant="primary" className={`${big} w-full`} disabled={busy}>Sign in</Button>
      <Button className={`${big} w-full`} disabled={busy} onClick={() => onConnect(true)}>I am new here: create my account</Button>
    </form>
  );
}

export function CopyStep({ agreed, setAgreed, busy, progress, mismatch, photos, leave, setLeave, moved, confirmed, setConfirmed, onCopy }: {
  agreed: boolean;
  setAgreed: (v: boolean) => void;
  busy: boolean;
  progress: Progress | null;
  mismatch: Mismatch | null;
  photos: PhotoProblem | null;
  /** The owner accepts moving without the photos. */
  leave: boolean;
  setLeave: (v: boolean) => void;
  moved: { at: string } | null;
  /** The owner wants to join the shop that has already moved. */
  confirmed: boolean;
  setConfirmed: (v: boolean) => void;
  onCopy: (fresh: boolean, replace?: boolean, withoutPhotos?: boolean) => void;
}) {
  return (
    <div className="space-y-4 text-lg">
      <p>Your shop is copied into a new shop on the server, then both sides are added up and compared. This can take a few minutes. Keep the app open.</p>
      <label className="flex items-start gap-3">
        <input type="checkbox" className="mt-1 h-6 w-6" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        <span>{TERMS_REQUIRED}</span>
      </label>
      {progress && <Bar label="Copying" progress={progress} />}
      {busy && !progress && <p role="status">Working…</p>}
      {mismatch && (
        <div role="alert" aria-label="The copy is not the same" className={`space-y-2 ${errorBoxClass}`}>
          <p className="font-bold">
            {mismatch.outdated
              ? 'Your shop has changed since the earlier copy. Make a new copy. The old, unused one can be deleted in the server’s back office.'
              : 'The copy did not match, so nothing was changed. This tablet works as before.'}
          </p>
          <ul className="list-disc pl-6">{mismatch.lines.slice(0, 20).map((l) => <li key={l}>{l}</li>)}</ul>
        </div>
      )}
      {photos && (
        <div role="alert" aria-label="Photos not sent" className={`space-y-2 ${errorBoxClass}`}>
          <p className="font-bold">{`${photos.left} photos cannot go to the server. ${photos.problem}`}</p>
          <p>You can move your records now and send the photos later, when the account may take them.</p>
          <label className="flex items-start gap-3">
            <input type="checkbox" className="mt-1 h-6 w-6" checked={leave} onChange={(e) => setLeave(e.target.checked)} />
            <span>Move without them for now. I know they stay only on this tablet until I send them, and are lost if I give them up.</span>
          </label>
          <Button className={`${big} w-full`} disabled={busy || !leave || !agreed} onClick={() => onCopy(false, false, true)}>
            Go on without the photos
          </Button>
        </div>
      )}
      {moved && (
        <div role="alert" aria-label="This shop has already moved" className={`space-y-2 ${errorBoxClass}`}>
          <p className="font-bold">{`This shop moved to the server on ${movedOn(moved.at)}, and another tablet is using it. Nothing was changed.`}</p>
          <p>
            You can add this tablet beside it, with receipt numbers of its own. The other tablet keeps working and its sales
            still arrive. If it is lost or broken, remove it in the back office, under Devices.
          </p>
          <label className="flex items-start gap-3">
            <input type="checkbox" className="mt-1 h-6 w-6" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>I want this tablet to join the shop that has already moved.</span>
          </label>
          <Button className={`${big} w-full`} disabled={busy || !confirmed} onClick={() => onCopy(false, true)}>Add this tablet</Button>
        </div>
      )}
      {mismatch?.outdated ? (
        <Button variant="primary" className={`${big} w-full`} disabled={busy || !agreed} onClick={() => onCopy(true)}>Make a new copy</Button>
      ) : (
        <Button variant="primary" className={`${big} w-full`} disabled={busy || !agreed} onClick={() => onCopy(false)}>Copy my shop</Button>
      )}
    </div>
  );
}

export function SwitchStep({ extra, skipped, warnings, manual, login, setLogin, busy, onSwitch }: {
  /** This tablet joins a shop another tablet is using. */
  extra: boolean;
  /** Photos left out of the copy on purpose. */
  skipped: number | null;
  warnings: string[];
  /** The owner has to type a login made by hand. */
  manual: boolean;
  login: TabletLogin;
  setLogin: (v: TabletLogin) => void;
  busy: boolean;
  onSwitch: () => void;
}) {
  return (
    <div className="space-y-4 text-lg">
      {!extra && <p role="status" className="font-semibold text-live">Copied and checked ✓ The totals on the server are the same as on this tablet.</p>}
      {skipped ? (
        <p role="note" className="rounded-xl border border-warn p-3">{`${skipped} photos are not going to the server now. They stay on this tablet: send them later from Settings, Owner settings.`}</p>
      ) : null}
      {warnings.length > 0 && (
        <ul role="note" aria-label="Please check" className="list-disc space-y-1 rounded-xl border border-warn p-3 pl-6">
          {warnings.map((w) => <li key={w}>{`Please check: ${w}.`}</li>)}
        </ul>
      )}
      <p>
        {extra
          ? 'The last step: this tablet joins the shop on the server as an extra tablet, with receipt numbers of its own. Only one shift can be open in an outlet: close the other tablet’s shift before you open one here, or give this tablet its own outlet in Devices. '
          : 'The last step: this tablet starts working with the server. Receipt numbers carry on. '}
        Your old records stay on this tablet until you remove them in Settings.
      </p>
      {manual && (
        <div role="group" aria-label="Tablet login" className="space-y-3 rounded-xl border border-warn p-3">
          <p>Your server could not make the tablet’s login by itself. In the server’s dashboard, add a new user for the tablet, then type its email and password here.</p>
          <Field label="Tablet login email" value={login.email} onChange={(v) => setLogin({ ...login, email: v })} type="email" />
          <Field label="Tablet login password" value={login.password} onChange={(v) => setLogin({ ...login, password: v })} type="password" />
        </div>
      )}
      <Button variant="primary" className={`${big} w-full`} disabled={busy} onClick={onSwitch}>
        {busy ? 'Switching…' : 'Switch this tablet'}
      </Button>
    </div>
  );
}

export function PhotosStep({ progress, unsent, onRetry, onDone, onStop }: {
  progress: Progress | null;
  unsent: PhotoProblem | null;
  onRetry: () => void;
  onDone: () => void;
  onStop: () => void;
}) {
  return (
    <div className="space-y-4 text-lg">
      <p role="status" className="font-semibold text-live">This tablet now works with the server ✓</p>
      {progress && <Bar label="Sending photos" progress={progress} />}
      {unsent ? (
        <>
          <div role="alert" aria-label="Photos not sent" className={`space-y-2 ${errorBoxClass}`}>
            <p className="font-bold">{`${unsent.left} photos are not on the server yet. ${unsent.problem}`}</p>
            <p>They stay on this tablet. You can also send them later: Settings, Owner settings, Send the photos that are left.</p>
          </div>
          <Button variant="primary" className={`${big} w-full`} onClick={onRetry}>Try again</Button>
          <Button className={`${big} w-full`} onClick={onDone}>Start selling</Button>
        </>
      ) : (
        <Button className={`${big} w-full`} onClick={onStop}>Stop and send them later</Button>
      )}
    </div>
  );
}
