// The backup page in three steps: choose a place, set a password, save the first copy. A finished step folds up; the rest of
// the page appears once backups run. Also where to come back to later.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Button, errorBoxClass, Icon, inputClass, type IconName } from '../ui';
import { passwordProblem } from './backup/format';
import { when } from './backup/rules';
import type { Activity, BackupService, BackupState } from './backup/service';
import { shopInfo } from './backup/snapshot';
import { deviceWord, onComputer } from '../counter/native/platform';
import { deletesShop } from './persist';
import { useBackupStatus, useBackupUi, type BackupUi } from './backup/ui/context';

export const WARNING = 'If you forget this password, nobody can open your backups, not even us.';
export const KEEP_SAFE = 'Keep these files safe. Don’t delete, rename or move them. If this computer breaks, they are the only way to get your shop back.';
const big = 'min-h-14 text-xl font-semibold';

export function BackupStep() {
  const ui = useBackupUi();
  return ui ? <Steps ui={ui} /> : null;
}

/** One step: its number (a tick once done) and picture. Folded up when it is done, with a line saying what was chosen. */
function Part({ n, icon, title, done, folded, summary, onChange, children }: {
  n: number;
  icon: IconName;
  title: string;
  done: boolean;
  folded: boolean;
  summary?: string;
  onChange?: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className={`rounded-2xl border-2 bg-surface p-4 ${done || folded ? 'border-line' : 'border-live'}`}>
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ${done ? 'bg-live text-on-strong' : 'bg-raised text-live'}`}>
          <Icon name={done ? 'check' : icon} className="h-6 w-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-bold">{`${n}. ${title}`}</h2>
          {folded && summary && <p className="text-base text-ink-2">{summary}</p>}
        </div>
        {folded && onChange && <Button onClick={onChange} aria-label={`Change: ${title}`}>Change</Button>}
      </div>
      {!folded && <div className="mt-4 space-y-3">{children}</div>}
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
  asOwner(job: () => Promise<unknown>, always?: boolean): () => void;
}

function Steps({ ui }: { ui: BackupUi }) {
  const { service } = ui;
  const { state, activity, unlocked } = useBackupStatus(service);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  if (!state) return null;
  const { files } = service.platform;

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
  const asOwner = (job: () => Promise<unknown>, always?: boolean) => () =>
    void run(async () => {
      if (await ui.askOwner(always)) await job();
    });

  const placed = placeOf(service, state) !== null;
  const ready = placed && state.key !== null && unlocked;
  /** Nothing here backs up by itself: every copy is the owner's to save. */
  const byHand = !files.canAutoSave && state.method === 'file';

  return (
    <div className="space-y-4 text-lg">
      <p>{`A backup is a locked copy of your whole shop. If this ${deviceWord()} is lost or broken, it brings your shop back.`}</p>

      <PlacePart service={service} state={state} busy={busy} run={run} asOwner={asOwner} open={placing || !placed} setOpen={setPlacing} />
      <PasswordPart service={service} state={state} placed={placed} unlocked={unlocked} byHand={byHand} busy={busy} setError={setError} run={run} asOwner={asOwner} />
      <BackupPart ui={ui} state={state} activity={activity} placed={placed} ready={ready} busy={busy} run={run} asOwner={asOwner} />

      <p role="alert" className={`min-h-6 ${error ? errorBoxClass : ''}`}>{error}</p>
      <details className="rounded-2xl border border-line bg-surface px-4">
        <summary className="min-h-12 cursor-pointer py-3 font-semibold">Learn more</summary>
        <ul className="list-disc space-y-2 pb-4 pl-6 text-base text-ink-2">
          {onComputer() && <li>{deletesShop()}</li>}
          <li>{`A copy that is only on this ${deviceWord()} is lost with it. Keep one somewhere else too.`}</li>
          {state.method === 'drive' && onComputer() && <li>On a computer, Google asks for a tap now and then before TenzPOS may save to your Drive. You will see “Tap here to back up to Google Drive”.</li>}
          <li>{byHand ? 'You save each copy yourself. Do it at the end of every day you sell.' : 'Backups run by themselves when you close your shift, and once a day while TenzPOS is open. Old ones are tidied for you.'}</li>
          <li>The files are locked with your backup password. Nobody can read them without it.</li>
          <li>Changing the password does not change older backups: they still open with the old one.</li>
        </ul>
      </details>
      <button type="button" onClick={ui.openRestore} className="min-h-12 font-semibold text-ink-2 underline">
        Restore my shop from a backup
      </button>
    </div>
  );
}

/**
 * The place the owner chose, or null. Where a folder can be chosen, a shop that only ever saved loose files has not chosen one:
 * the step is not done until it has.
 */
function placeOf(service: BackupService, state: BackupState): 'drive' | 'folder' | 'file' | null {
  if (state.method === 'drive') return 'drive';
  if (state.method === null) return null;
  const { folder } = service.platform.files;
  return !folder ? 'file' : folder.name ? 'folder' : null;
}

function PlacePart({ service, state, busy, asOwner, open, setOpen }: PartProps & { service: BackupService; open: boolean; setOpen: (open: boolean) => void }) {
  const { google, files } = service.platform;
  const folder = files.folder;
  const drive = google !== null;
  const chosen = placeOf(service, state);

  const card = (id: 'drive' | 'folder' | 'file', icon: IconName, title: string, detail: string, choose: () => Promise<unknown>, best = false) => (
    <button
      type="button"
      aria-pressed={chosen === id}
      disabled={busy}
      onClick={asOwner(async () => {
        if ((await choose()) !== false) setOpen(false);
      })}
      className={`card-pick flex min-h-36 w-full flex-col items-center gap-2 rounded-2xl border-2 p-4 text-center disabled:opacity-60 ${chosen === id ? 'card-chosen border-live bg-raised' : 'border-line bg-surface hover:border-live'} ${best && chosen === null && !busy ? 'guide-here' : ''}`}
    >
      <Icon name={icon} className="h-9 w-9 text-live" />
      <span className="text-xl font-bold">{chosen === id ? `${title} ✓` : title}</span>
      <span className="text-base text-ink-2">{detail}</span>
    </button>
  );

  const summary = chosen === 'drive' ? 'Google Drive' : chosen === 'folder' ? `The folder “${folder!.name}”` : `A file you save${files.canAutoSave ? ' in Downloads' : ' each time'}`;
  return (
    <Part n={1} icon="folder" title="Choose a place" done={chosen !== null} folded={!open} summary={summary} onChange={() => setOpen(true)}>
      <div className="grid gap-4 sm:grid-cols-2">
        {drive && card('drive', 'cloud', 'Google Drive', `Kept online in your own Google account, so it is safe even if the ${deviceWord()} is gone.`, () => service.setMethod('drive'), true)}
        {folder && card('folder', 'folder', 'A folder', 'Choose a folder once. Every backup is saved there for you.', () => service.chooseFolder(), !drive)}
        {!folder && card('file', 'download', 'A file', deviceWord() === 'computer' ? 'You save a file each time, then copy it to a USB stick or your email.' : onComputer() ? 'You send a file each time: to your email, iCloud Drive or another phone.' : 'Saved in the tablet’s Downloads. Send copies somewhere else yourself.', () => service.setMethod('file'), !drive)}
      </div>
      {folder && (
        <p className="text-base text-ink-2">
          Make a new folder for it, called <strong>TenzPOS backup</strong>. The best place is a USB stick, or inside your OneDrive or
          iCloud Drive folder: then there is a copy even if this computer breaks.
        </p>
      )}
      {chosen !== null && <Button onClick={() => setOpen(false)}>Keep it as it is</Button>}
    </Part>
  );
}

function PasswordPart({ service, state, placed, unlocked, byHand, busy, setError, run, asOwner }: PartProps & {
  service: BackupService;
  placed: boolean;
  unlocked: boolean;
  byHand: boolean;
  setError: (e: string) => void;
}) {
  const [changing, setChanging] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [hint, setHint] = useState('');
  const locked = state.key !== null && !unlocked;
  const folded = !changing && !locked && (state.key !== null || !placed);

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
      // A password that is there already is never changed on a PIN typed earlier.
    }, state.key !== null)();
  }

  return (
    <>
      <Part n={2} icon="key" title="Set a password" done={state.key !== null && unlocked} folded={folded} summary={state.key ? 'Password set ✓' : 'Do step 1 first.'} {...(state.key ? { onChange: () => setChanging(true) } : {})}>
        {locked && !changing ? (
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
            <p>{byHand ? 'Type your backup password before you save a copy.' : 'Type your backup password to turn automatic backup on again.'}</p>
            <Field label="Backup password" secret value={password} onChange={setPassword} />
            <Button type="submit" variant="primary" disabled={busy} className={`${big} w-full`}>{byHand ? 'Unlock' : 'Turn backup on'}</Button>
            <Button onClick={() => setChanging(true)}>Change password</Button>
          </form>
        ) : (
          <form onSubmit={(e) => void savePassword(e)} aria-label="Set the backup password" className="space-y-3">
            <p className="rounded-xl border border-warn p-3 font-semibold">{WARNING}</p>
            <Field label="Backup password (8 or more letters or numbers)" secret value={password} onChange={setPassword} />
            <Field label="Type the password again" secret value={again} onChange={setAgain} />
            <Field label="Hint to remind you (optional)" value={hint} onChange={setHint} />
            <p className="text-base text-ink-2">Anyone who has a backup file can read the hint, so do not write the password in it.</p>
            <Button type="submit" variant="primary" disabled={busy} className={`${big} w-full ${password && password === again && !busy ? 'guide-here' : ''}`}>
              Save password
            </Button>
            {changing && <Button onClick={() => setChanging(false)}>Keep the old one</Button>}
          </form>
        )}
      </Part>
      {state.key && state.hint && (
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy} onClick={showHint ? () => setShowHint(false) : asOwner(async () => setShowHint(true), true)}>Show my backup password hint</Button>
          {showHint && <p role="status">{`Your hint: ${state.hint}`}</p>}
        </div>
      )}
    </>
  );
}

function BackupPart({ ui: { service }, state, activity, placed, ready, busy, run, asOwner }: PartProps & {
  ui: BackupUi;
  activity: Activity;
  placed: boolean;
  ready: boolean;
}) {
  /** A copy just sent, waiting for the owner to say whether it arrived. */
  const [copy, setCopy] = useState<{ createdAt: string } | null>(null);
  const { canAutoSave, folder } = service.platform.files;
  const auto = state.method === 'drive' || canAutoSave;
  const first = state.lastGoodAt === null;
  return (
    <Part n={3} icon="download" title={first ? 'Save your first backup' : 'Save a backup'} done={!first && placed} folded={!ready && (first || !placed)} summary={!placed ? 'Do step 1 first.' : 'Do step 2 first.'}>
      {state.lastGoodAt && <p role="status" className="font-semibold text-live">{`Last backup: ${when(state.lastGoodAt, service.deps.now())} ✓`}</p>}
      {state.lastError && <p className={errorBoxClass}>{state.lastError}</p>}
      {state.dateWrong && <p role="note" className={errorBoxClass}>{`The date on this ${deviceWord()} looks wrong: a backup is dated later than today, so no old backup was removed. Check the date and time in the ${deviceWord()}’s settings.`}</p>}
      {state.keptOlder && auto && (
        <div role="group" aria-label="Older backups" className="space-y-2 rounded-xl border border-line p-3">
          <p>Backups made before you restored are kept, and are not removed for you. When you are sure this is the right shop, you can let TenzPOS tidy them like the others.</p>
          <Button disabled={busy} onClick={asOwner(() => service.releaseOlder())}>Tidy the older backups too</Button>
        </div>
      )}
      {state.method === 'file' && folder?.name && !canAutoSave ? (
        <Button variant="primary" className={`${big} guide-here w-full`} disabled={busy} onClick={() => void run(() => service.allowFolder())}>
          {`Keep saving in “${folder.name}”`}
        </Button>
      ) : auto ? (
        <Button variant="primary" className={`${big} w-full ${first && ready && !busy && activity === null ? 'guide-here' : ''}`} disabled={!ready || busy || activity !== null} onClick={() => void run(() => (state.method === 'drive' ? service.openDrive() : service.backupNow()))}>
          {activity === 'waiting' ? 'Waiting for the sale to finish…' : activity === 'working' ? 'Backing up…' : first ? 'Make my first backup' : 'Back up now'}
        </Button>
      ) : null}
      {state.method === 'file' && (
        <>
          {folder?.name ? (
            <p className="flex gap-3 rounded-xl border-2 border-warn bg-warn/10 p-3 text-base font-semibold">
              <Icon name="folder" className="h-6 w-6 shrink-0 text-warn" />
              <span>{KEEP_SAFE} If the folder is only on this computer, it is lost with the computer, so copy the files to a USB stick now and then.</span>
            </p>
          ) : (
            <p className="text-base text-ink-2">{`A copy that stays on this ${deviceWord()} is lost with the ${deviceWord()}. Send one to your email or another phone now and then.`}</p>
          )}
          <Button variant={auto ? 'secondary' : 'primary'} className={`${big} w-full ${!auto && first && ready && !busy && !copy ? 'guide-here' : ''}`} disabled={!ready || busy} onClick={asOwner(async () => setCopy(await service.shareCopy()))}>
            {deviceWord() !== 'computer' ? 'Send a copy' : auto ? 'Save a copy somewhere else' : 'Save a copy'}
          </Button>
          {copy && (
            <div role="group" aria-label="Was the copy saved?" className="space-y-2 rounded-xl border border-line p-3">
              <p>{deviceWord() === 'computer' ? 'The file is in your Downloads. Did you copy it to a USB stick or your email?' : `Did the copy arrive somewhere safe, outside this ${deviceWord()}?`}</p>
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
