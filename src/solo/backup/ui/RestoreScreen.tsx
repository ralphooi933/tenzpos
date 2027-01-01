// Putting a shop back: from Google Drive or a file, then the password, then (over a shop that is already here) the owner's PIN
// and the word RESTORE.
import { useState, type FormEvent } from 'react';
import type { Deps } from '../../../counter/services/deps';
import { deviceWord } from '../../../counter/native/platform';
import { verifyOwnerPin } from '../../../counter/services/pin';
import { lockedMessage, PinError } from '../../../counter/services/errors';
import { BrandLogo, Button, errorBoxClass, Icon, inputClass } from '../../../ui';
import type { OpenOptions } from '../../database';
import { DriveClient, DriveError, type DriveFile, type DriveOptions } from '../drive';
import { BackupError, keyInfoOf, type ParsedBackup } from '../format';
import type { BackupPlatform } from '../platform';
import { openBackup, readBackup, restoreBackup, type Opened } from '../restore';
import { when } from '../rules';
import { newerBackup } from '../newer';
import { emptyState, vaultEntry, type BackupState, type Method } from '../service';

export const CONFIRM_WORD = 'RESTORE';
const big = 'min-h-14 text-xl font-semibold';
/** A backup is far smaller than this; a larger file is not one. */
const MAX_FILE = 1024 * 1024 * 1024;

export interface RestoreScreenProps {
  deps: Deps;
  platform: BackupPlatform;
  /** There is a shop on this tablet that the restore would replace. */
  existing: boolean;
  onCancel: () => void;
  /** Stops everything that writes; the returned function starts it again. */
  onBegin?: () => () => void;
  /** Keeps a copy of the shop that is about to be replaced, when that needs nobody's help. */
  saveCurrent?: () => Promise<unknown>;
  /** After a restore was prepared: restart the app. */
  onDone?: () => void;
  options?: { db?: OpenOptions; drive?: DriveOptions };
}

type Stage =
  | { at: 'source' }
  | { at: 'list'; files: DriveFile[] }
  | { at: 'password'; parsed: ParsedBackup; from: Method }
  | { at: 'confirm'; opened: Opened; from: Method };

export function RestoreScreen({ deps, platform, existing, onCancel, onBegin, onDone, saveCurrent, options }: RestoreScreenProps) {
  const [stage, setStage] = useState<Stage>({ at: 'source' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [showHint, setShowHint] = useState(false);
  const [pin, setPin] = useState('');
  const [word, setWord] = useState('');
  /** When a backup of this shop newer than the chosen one was made, as far as can be seen from here. */
  const [newer, setNewer] = useState<string | null>(null);
  const [inDrive, setInDrive] = useState<DriveFile[]>([]);
  const drive = platform.google ? new DriveClient(platform.google, options?.drive) : null;

  async function run(label: string, job: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await job();
    } catch (e) {
      console.error(e);
      setError(
        e instanceof BackupError || e instanceof DriveError
          ? e.message
          : e instanceof PinError
            ? e.reason === 'locked' ? `${lockedMessage(e)}.` : 'That is not the owner PIN.'
            : `That did not work. Nothing on this ${deviceWord()} has changed. Try again; if the ${deviceWord()} is full, delete some ${deviceWord() === 'computer' ? 'files' : 'photos or apps'} first.`,
      );
    } finally {
      setBusy(null);
    }
  }

  const take = async (bytes: Uint8Array, from: Method) => {
    const parsed = await readBackup(bytes);
    setNewer(await newerBackup(deps, platform, parsed.header, inDrive, existing));
    setPassword('');
    setShowHint(false);
    setStage({ at: 'password', parsed, from });
  };

  const fromDrive = () =>
    void run('Looking in Google Drive…', async () => {
      await platform.google!.get(true);
      const files = await drive!.list();
      setInDrive(files);
      setStage({ at: 'list', files });
    });

  const fromFile = (file: File | undefined) => {
    if (!file) return;
    void run('Reading the file…', async () => {
      if (file.size > MAX_FILE) throw new BackupError('not-backup');
      await take(new Uint8Array(await file.arrayBuffer()), 'file');
    });
  };

  const open = (e: FormEvent) => {
    e.preventDefault();
    if (stage.at !== 'password') return;
    const { parsed, from } = stage;
    void run('Opening the backup…', async () => {
      setStage({ at: 'confirm', opened: await openBackup(parsed, password), from });
      setPassword('');
    });
  };

  const restore = (e: FormEvent) => {
    e.preventDefault();
    if (stage.at !== 'confirm') return;
    const { opened, from } = stage;
    void run('Restoring your shop. Keep the app open…', async () => {
      if (existing) await verifyOwnerPin(deps, pin);
      const { header } = opened.parsed;
      const state: BackupState = {
        ...emptyState(deps.now().toISOString()),
        method: from,
        key: keyInfoOf(header),
        hint: header.hint,
        lastGoodAt: header.createdAt,
        lastSnapshotAt: header.createdAt,
      };
      // Its failing is no reason to stop: the screen has said what is lost.
      await saveCurrent?.().catch((x: unknown) => console.warn(x));
      const resume = onBegin?.();
      try {
        await restoreBackup(deps, opened, { db: options?.db, backupState: state });
      } catch (e2) {
        resume?.();
        throw e2;
      }
      // Automatic backup carries on with the same password. If the tablet cannot keep the key, it asks for it once.
      await platform.vault.set(vaultEntry(header.kdf.salt, opened.key.raw)).catch((x: unknown) => console.warn(x));
      (onDone ?? (() => window.location.reload()))();
      await new Promise(() => undefined); // The app restarts; the screen stays as it is until then.
    });
  };

  const newerNote = newer && (
    <p role="note" className="rounded-xl border-2 border-warn p-3 font-semibold">
      {`There is a newer backup of this shop, made ${when(newer, deps.now())}. Restoring this older one loses what was sold after it. Tap Back and choose the newer one, unless you mean to go back.`}
    </p>
  );
  const described = (p: ParsedBackup) => `${p.header.shopName}, backed up ${when(p.header.createdAt, deps.now())}`;

  return (
    <main className="min-h-dvh overflow-y-auto bg-canvas p-6 text-ink">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 text-lg">
        <BrandLogo className="mx-auto" />
        <h1 className="text-center text-3xl font-bold">Restore my shop from a backup</h1>

        {stage.at === 'source' && (
          <>
            <p className="text-center text-ink-2">
              Find your newest backup: the file with the latest date in its name. It is in your backup folder, on your USB stick or in your email.
            </p>
            {drive && (
              <Button variant="primary" className={big} disabled={busy !== null} onClick={fromDrive}>
                <Icon name="cloud" className="mr-2 inline-block h-6 w-6 align-middle" />
                From Google Drive
              </Button>
            )}
            <label className="block rounded-2xl border-2 border-line bg-surface p-4 text-xl font-semibold">
              <Icon name="folder" className="mr-2 inline-block h-6 w-6 align-middle text-live" />
              From a file (its name ends in .tenzpos)
              <input type="file" className="mt-2 block w-full text-base font-normal" disabled={busy !== null} onChange={(e) => fromFile(e.target.files?.[0])} />
            </label>
          </>
        )}

        {stage.at === 'list' && (
          <>
            {stage.files.length === 0 && (
              <p>No backups were found. Check that this is the Google account you used for backup.</p>
            )}
            <ul aria-label="Backups in Google Drive" className="space-y-2">
              {stage.files.map((f) => (
                <li key={f.id}>
                  <Button
                    className={`${big} w-full`}
                    disabled={busy !== null}
                    onClick={() => void run('Downloading…', async () => take(await drive!.download(f.id), 'drive'))}
                  >
                    {`${f.shopName || f.name} · ${when(f.createdAt, deps.now())} · ${(f.size / 1048576).toFixed(1)} MB`}
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}

        {stage.at === 'password' && (
          <form onSubmit={open} aria-label="Open the backup" className="space-y-3">
            <p>{described(stage.parsed)}</p>
            {newerNote}
            <label className="block font-semibold">
              Backup password
              <input type="password" autoComplete="off" className={`${inputClass} mt-1 min-h-14 w-full text-xl font-normal`} value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            {stage.parsed.header.hint && (
              <Button onClick={() => setShowHint(!showHint)}>Show my backup password hint</Button>
            )}
            {showHint && <p role="status">{`Your hint: ${stage.parsed.header.hint}`}</p>}
            <Button type="submit" variant="primary" className={`${big} w-full`} disabled={password === '' || busy !== null}>
              Open backup
            </Button>
          </form>
        )}

        {stage.at === 'confirm' && (
          <form onSubmit={restore} aria-label="Confirm restore" className="space-y-3">
            <p className="font-semibold">{described(stage.opened.parsed)}</p>
            <p>The password is right and the file is whole.</p>
            {newerNote}
            {existing && (
              <>
                <p className="rounded-xl border-2 border-danger p-3">
                  {`Everything now on this ${deviceWord()} will be replaced. Sales made after this backup will be gone.`}
                </p>
                <label className="block font-semibold">
                  Owner PIN
                  <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} className={`${inputClass} mt-1 min-h-14 w-full text-xl`} value={pin} onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, ''))} />
                </label>
                <label className="block font-semibold">
                  {`Type ${CONFIRM_WORD} to go ahead`}
                  <input autoComplete="off" className={`${inputClass} mt-1 min-h-14 w-full text-xl`} value={word} onChange={(e) => setWord(e.target.value)} />
                </label>
              </>
            )}
            <Button
              type="submit"
              variant={existing ? 'danger' : 'primary'}
              className={`${big} w-full`}
              disabled={busy !== null || (existing && (pin.length !== 6 || word !== CONFIRM_WORD))}
            >
              Restore my shop
            </Button>
          </form>
        )}

        {busy && <p role="status" className="text-center font-semibold">{busy}</p>}
        <p role="alert" className={`min-h-6 ${error ? errorBoxClass : ''}`}>{error}</p>
        <button type="button" onClick={onCancel} disabled={busy !== null} className="min-h-12 self-center px-4 font-semibold text-ink-2 underline">
          Back
        </button>
      </div>
    </main>
  );
}
