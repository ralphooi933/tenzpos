// The guide's backup step: where backups go, the backup password, the first backup. Also where to come back to later.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Button, errorBoxClass, inputClass } from '../ui';
import { passwordProblem } from './backup/format';
import { when } from './backup/rules';
import type { Activity, BackupService, BackupState } from './backup/service';
import { shopInfo } from './backup/snapshot';
import { deviceWord, onComputer } from '../counter/native/platform';
import { CLEARING_DELETES_SHOP } from './persist';
import { useBackupStatus, useBackupUi, type BackupUi } from './backup/ui/context';

export const WARNING = 'If you forget this password, nobody can open your backups, not even us.';
const big = 'min-h-14 text-xl font-semibold';

export function BackupStep() {
  const ui = useBackupUi();
  return ui ? <Steps ui={ui} /> : null;
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3 border-t border-line pt-3">
      <h3 className="text-xl font-bold">{title}</h3>
      {children}
    </section>
  );
}

function Field({ label, value, onChange, secret }: { label: string; value: string; onChange: (v: string) => void; secret?: boolean }) {
  return (
    <label className="block text-lg font-semibold">
      {label}
      <input
        className={`${inputClass} mt-1 min-h-14 w-full text-xl font-normal`}
        type={secret ? 'password' : 'text'}
        autoComplete="off"
        maxLength={secret ? 200 : 100}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

interface PartProps {
  state: BackupState;
  busy: boolean;
  /** Runs a job, showing what went wrong. */
  run(job: () => Promise<unknown>): Promise<void>;
  /** The same, after the owner's PIN. */
  asOwner(job: () => Promise<unknown>): () => void;
}

function Steps({ ui }: { ui: BackupUi }) {
  const { service } = ui;
  const { state, activity, unlocked } = useBackupStatus(service);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!state) return null;
  const drive = service.platform.google !== null;
  const canAutoSave = service.platform.files.canAutoSave;

  async function run(job: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work. Tap the button again.');
    } finally {
      setBusy(false);
    }
  }
  const asOwner = (job: () => Promise<unknown>) => () =>
    void run(async () => {
      if (await ui.askOwner()) await job();
    });

  const choice = (method: 'drive' | 'file', title: string, detail: string, disabled = false) => (
    <button
      type="button"
      aria-pressed={state.method === method}
      disabled={busy || disabled}
      onClick={asOwner(() => service.setMethod(method))}
      className={`flex min-h-20 w-full flex-col items-start rounded-2xl border-2 p-4 text-left disabled:opacity-60 ${state.method === method ? 'border-primary bg-raised' : 'border-line bg-surface'}`}
    >
      <span className="text-xl font-bold">{state.method === method ? `${title} ✓` : title}</span>
      <span className="text-base text-ink-2">{detail}</span>
    </button>
  );

  const ready = state.method !== null && state.key !== null && unlocked;
  /** Nothing here backs up by itself: every copy is the owner's to save. */
  const byHand = !canAutoSave && (state.method === 'file' || (state.method === null && !drive));

  return (
    <div className="space-y-4 text-lg">
      <p>{`A backup is a locked copy of your whole shop. If this ${deviceWord()} is lost or broken, you put it back on a new one.`}</p>
      {onComputer() && <p className="font-semibold">{CLEARING_DELETES_SHOP}</p>}
      {byHand && (
        <p className="rounded-xl border-2 border-warn p-3 font-semibold">
          {`This ${deviceWord()} does not back up by itself. You have to save each copy: tap Send a copy, at the end of every day you sell.`}
        </p>
      )}

      <Part title="1. Where should backups go?">
        {choice(
          'drive',
          'Google Drive (recommended)',
          drive ? `Kept in your own Google account, so it is safe even if the ${deviceWord()} is gone.` : onComputer() ? 'Not available on a computer yet. Use a file for now.' : 'Not available in this build.',
          !drive,
        )}
        {choice('file', 'A file', onComputer() ? 'Each time, you save a file, then copy it to a USB stick or your email.' : 'Saved in the tablet’s Downloads. Send copies somewhere else yourself.')}
      </Part>

      <PasswordPart service={service} state={state} unlocked={unlocked} byHand={byHand} busy={busy} setError={setError} run={run} asOwner={asOwner} />

      <BackupPart ui={ui} state={state} activity={activity} ready={ready} busy={busy} run={run} asOwner={asOwner} />

      <p role="alert" className={`min-h-6 ${error ? errorBoxClass : ''}`}>{error}</p>
      <button type="button" onClick={ui.openRestore} className="min-h-12 font-semibold text-ink-2 underline">
        Restore my shop from a backup
      </button>
    </div>
  );
}

function PasswordPart({ service, state, unlocked, byHand, busy, setError, run, asOwner }: PartProps & {
  service: BackupService;
  unlocked: boolean;
  byHand: boolean;
  setError: (e: string) => void;
}) {
  const [changing, setChanging] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [hint, setHint] = useState('');
  const passwordForm = !state.key || changing;

  async function savePassword(e: FormEvent) {
    e.preventDefault();
    const shopName = await shopInfo(service.server).then((i) => i.shopName, () => '');
    const problem = passwordProblem(password, again, hint, shopName);
    if (problem) return setError(problem);
    asOwner(async () => {
      await service.setPassword(password, hint);
      setPassword('');
      setAgain('');
      setHint('');
      setChanging(false);
    })();
  }

  return (
    <Part title="2. Your backup password">
      <p className="rounded-xl border border-warn p-3 font-semibold">{WARNING}</p>
      {passwordForm ? (
        <form onSubmit={(e) => void savePassword(e)} aria-label="Set the backup password" className="space-y-3">
          <Field label="Backup password (8 or more letters or numbers)" secret value={password} onChange={setPassword} />
          <Field label="Type the password again" secret value={again} onChange={setAgain} />
          <Field label="Hint to remind you (optional)" value={hint} onChange={setHint} />
          <p className="text-base text-ink-2">Anyone who has a backup file can read the hint, so do not write the password in it.</p>
          {changing && <p className="text-base text-ink-2">Older backups still open with the old password.</p>}
          <Button type="submit" variant="primary" disabled={busy} className={`${big} w-full`}>
            Save password
          </Button>
        </form>
      ) : !unlocked ? (
        <form
          aria-label="Type the backup password"
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await service.unlock(password);
              setPassword('');
            });
          }}
        >
          <p>
            {byHand
              ? `This ${deviceWord()} cannot keep the key, so type your backup password before you save a copy.`
              : 'This device cannot keep the key, so type your backup password to turn automatic backup on again.'}
          </p>
          <Field label="Backup password" secret value={password} onChange={setPassword} />
          <Button type="submit" variant="primary" disabled={busy} className={`${big} w-full`}>{byHand ? 'Unlock' : 'Turn backup on'}</Button>
        </form>
      ) : (
        <p className="font-semibold text-live">Password set ✓</p>
      )}
      {state.key && (
        <div className="flex flex-wrap gap-3">
          {state.hint && <Button disabled={busy} onClick={showHint ? () => setShowHint(false) : asOwner(async () => setShowHint(true))}>Show my backup password hint</Button>}
          {!changing && <Button onClick={() => setChanging(true)}>Change password</Button>}
        </div>
      )}
      {showHint && <p role="status">{`Your hint: ${state.hint}`}</p>}
    </Part>
  );
}

function BackupPart({ ui: { service }, state, activity, ready, busy, run, asOwner }: PartProps & {
  ui: BackupUi;
  activity: Activity;
  ready: boolean;
}) {
  /** A copy just sent, waiting for the owner to say whether it arrived. */
  const [copy, setCopy] = useState<{ createdAt: string } | null>(null);
  const canAutoSave = service.platform.files.canAutoSave;
  return (
    <Part title="3. Make a backup">
      {state.lastGoodAt && <p role="status" className="font-semibold text-live">{`Last backup: ${when(state.lastGoodAt, service.deps.now())} ✓`}</p>}
      {state.lastError && <p className={errorBoxClass}>{state.lastError}</p>}
      {state.dateWrong && <p role="note" className={errorBoxClass}>{`The date on this ${deviceWord()} looks wrong: a backup is dated later than today, so no old backup was removed. Check the date and time in the ${deviceWord()}’s settings.`}</p>}
      {state.keptOlder && (state.method === 'drive' || canAutoSave) && (
        <div role="group" aria-label="Older backups" className="space-y-2 rounded-xl border border-line p-3">
          <p>Backups made before you restored are kept, and are not removed for you. When you are sure this is the right shop, you can let TenzPOS tidy them like the others.</p>
          <Button disabled={busy} onClick={asOwner(() => service.releaseOlder())}>Tidy the older backups too</Button>
        </div>
      )}
      {!ready && <p className="text-ink-2">Do steps 1 and 2 first.</p>}
      {(state.method === 'drive' || canAutoSave) && (
        <Button variant="primary" className={`${big} w-full`} disabled={!ready || busy || activity !== null} onClick={() => void run(() => service.backupNow())}>
          {activity === 'waiting' ? 'Waiting for the sale to finish…' : activity === 'working' ? 'Backing up…' : state.lastGoodAt ? 'Back up now' : 'Make my first backup'}
        </Button>
      )}
      {state.method === 'file' && (
        <>
          <p className="text-base text-ink-2">
            {`A copy that stays on this ${deviceWord()} is lost with the ${deviceWord()}. Send one to your email or another phone now and then.`}
          </p>
          <Button className={`${big} w-full`} disabled={!ready || busy} onClick={asOwner(async () => setCopy(await service.shareCopy()))}>
            Send a copy
          </Button>
          {copy && (
            <div role="group" aria-label="Was the copy saved?" className="space-y-2 rounded-xl border border-line p-3">
              <p>{`Did the copy arrive somewhere safe, outside this ${deviceWord()}?`}</p>
              <div className="flex gap-3">
                <Button variant="primary" onClick={asOwner(async () => { await service.confirmShared(copy); setCopy(null); })}>Yes, it is saved</Button>
                <Button onClick={() => setCopy(null)}>No</Button>
              </div>
            </div>
          )}
        </>
      )}
    </Part>
  );
}
