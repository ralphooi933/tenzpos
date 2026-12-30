import { useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ValidationError } from '../../services/errors';
import { formatDateTimeDMY } from '../../../domain';
import { APP_VERSION } from '../../../shared/appVersion';
import { backupFileName, exportBackup, importBackup, MAX_BACKUP_BYTES } from '../../sync/backup';
import { dismissProblem, retryProblems } from '../../sync/problems';
import { shiftRefused } from '../drawerWords';
import { redeemPairingCode } from '../../sync/pair';
import { syncConfig, unsyncedMessage } from '../../sync/pull';
import { downloadBlob } from '../../../shared/download';
import type { SyncState } from '../../sync/scheduler';
import { Button, Panel, inputClass, errorBoxClass } from '../../../ui';
import { Dialog } from '../components/Dialog';
import { UpdateReadiness } from '../components/UpdateReadiness';
import { OwnerPinDialog } from '../components/OwnerPinDialog';
import { useDeps } from '../DepsContext';
import { useSync, useSyncStatus } from '../SyncContext';
import { useUpdateActions, useUpdateStatus } from '../UpdateContext';
import { syncErrorMessage } from '../syncMessages';
import { has, onDevice } from '../../../shared/mode';
import { nativeNeededText, readyText } from './updateText';

const STATE_TEXT: Record<SyncState, string> = {
  idle: 'Up to date',
  syncing: 'Syncing…',
  offline: 'Offline',
  signin: 'Sign-in needed',
  error: 'Error — will retry',
  suspended: 'Subscription lapsed — sales are kept here',
};

const message = syncErrorMessage;

const btn = 'text-lg font-semibold';
const input = `${inputClass} mt-1 w-full text-lg font-normal`;

/** Server URL, anon key and the device login. `title` names the form (Sync screen, or first set-up). */
export function BindForm({ title = 'Bind device', primary = true }: { title?: string; primary?: boolean }) {
  const uid = useId();
  const sync = useSync();
  // A build made for one hosted server already knows it.
  const [url, setUrl] = useState(sync.config?.url ?? (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '');
  const [anonKey, setAnonKey] = useState(sync.config?.anonKey ?? (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? '');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  /** Binds with the login `get` answers, holding the buttons and showing what happened. */
  async function bindWith(get: () => Promise<{ email: string; password: string }>) {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const login = await get();
      const { deviceId } = await sync.bind({ url: url.trim(), anonKey: anonKey.trim(), ...login });
      setPassword('');
      setNote({ ok: true, text: `Bound as ${deviceId}` });
    } catch (err) {
      setNote({ ok: false, text: message(err) });
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void bindWith(async () => ({ email: email.trim(), password }));
  }

  function pair() {
    void bindWith(async () => {
      const login = await redeemPairingCode(url.trim(), anonKey.trim(), code.trim());
      // The code is used up. Keep the login in the form, so a failed bind can be tried again with "Bind device".
      setCode('');
      setEmail(login.email);
      setPassword(login.password);
      return { email: login.email, password: login.password };
    });
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void, type = 'text') => (
    <label htmlFor={`${uid}-${id}`} className="block text-lg font-semibold">
      {label}
      <input
        id={`${uid}-${id}`}
        type={type}
        value={value}
        autoComplete="off"
        onChange={(e) => set(e.target.value)}
        className={input}
      />
    </label>
  );

  return (
    <form onSubmit={submit} className="space-y-3 rounded-2xl border border-line bg-surface p-5 text-ink" aria-label="Bind device">
      <h2 className="text-2xl font-bold text-ink">{title}</h2>
      {field('url', 'Server URL', url, setUrl, 'url')}
      {field('key', 'Anon key', anonKey, setAnonKey)}
      <div className="flex items-end gap-3">
        <div className="grow">{field('code', 'Pairing code', code, setCode)}</div>
        <Button type="button" variant="secondary" disabled={busy || !url.trim() || !anonKey.trim() || !code.trim()} onClick={pair} className={btn}>
          Pair with code
        </Button>
      </div>
      <p className="text-ink-2">Get a code on the back office's Devices page. Or type the tablet login below.</p>
      {field('email', 'Device email', email, setEmail, 'email')}
      {field('password', 'Password', password, setPassword, 'password')}
      <p role={note?.ok === false ? 'alert' : 'status'} className={`min-h-6 text-lg ${note?.ok ? 'text-success' : note ? errorBoxClass : ''}`}>
        {note?.text}
      </p>
      <Button
        type="submit"
        variant={primary ? 'primary' : 'secondary'}
        disabled={busy || !url.trim() || !anonKey.trim() || !email.trim() || !password}
        className={btn}
      >
        {busy ? 'Binding…' : 'Bind device'}
      </Button>
    </form>
  );
}

/** App version, where the self-update stands, and a manual check. */
function AppUpdates() {
  const update = useUpdateStatus();
  const { checkNow } = useUpdateActions();
  const line =
    update.state === 'up-to-date'
      ? 'Up to date'
      : update.state === 'checking'
        ? 'Checking for updates…'
        : update.state === 'downloading'
          ? `Downloading update ${update.version}…`
          : update.state === 'ready'
            ? readyText(update.version)
            : update.state === 'native-needed'
              ? nativeNeededText(update.version)
              : update.state === 'error'
                ? "Couldn't check for updates"
                : null;
  return (
    <Panel className="space-y-2 p-5 text-ink">
      <h2 className="text-2xl font-bold">App updates</h2>
      <p className="text-lg">{`App version ${APP_VERSION}`}</p>
      {line && (
        <p role="status" className="text-lg font-semibold">
          {line}
        </p>
      )}
      {update.lastCheckedAt !== null && (
        <p className="text-lg text-ink-2">{`Last checked ${formatDateTimeDMY(new Date(update.lastCheckedAt).toISOString())}`}</p>
      )}
      <div className="flex flex-wrap gap-3 pt-1">
        {update.state === 'native-needed' && update.apkUrl && (
          <Button variant="primary" onClick={() => window.open(update.apkUrl!, '_system')} className={btn}>
            Download the new app
          </Button>
        )}
        <Button
          variant="secondary"
          disabled={update.state === 'checking' || update.state === 'downloading'}
          onClick={() => void checkNow()}
          className={btn}
        >
          Check for updates
        </Button>
      </div>
    </Panel>
  );
}

export function SyncSettings() {
  const deps = useDeps();
  const sync = useSync();
  const status = useSyncStatus();
  const [confirmResync, setConfirmResync] = useState(false);
  /** The problem action waiting for the owner PIN. */
  const [pinFor, setPinFor] = useState<{ kind: 'retry' } | { kind: 'dismiss'; id: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const data = useLiveQuery(async () => {
    const [settings, config, pending, problems, conflicts, lastSync] = await Promise.all([
      deps.db.settings.get('settings'),
      syncConfig(deps),
      deps.db.outbox.count(),
      // Oldest first: the order they are retried in.
      deps.db.syncProblems.orderBy('id').toArray(),
      deps.db.syncConflicts.orderBy('at').reverse().toArray(),
      deps.db.meta.get('lastSyncAt'),
    ]);
    return { settings, config, pending, problems, conflicts, lastSync: lastSync?.value as string | undefined };
  }, [deps]);

  if (!data) return null;
  const lastSyncAt = status?.lastSyncAt ?? data.lastSync ?? null;

  /** Runs fn with the buttons held; the note is fn's own text when it returns one, else done. */
  async function run(fn: () => Promise<string | void>, done: string) {
    setBusy(true);
    setNote(null);
    try {
      const text = await fn();
      setNote({ ok: true, text: text ?? done });
    } catch (e) {
      setNote({ ok: false, text: message(e) });
    } finally {
      setBusy(false);
    }
  }

  // Export reads only the local database, so it works on an unbound, signed-out tablet.
  async function doExport() {
    const file = await exportBackup(deps);
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    if (!(await downloadBlob(backupFileName(file.deviceId, deps.now()), blob))) throw new Error('The backup was not saved.');
  }

  const solo = onDevice();
  const serverLink = has('serverLink');

  async function doImport(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy(true);
    setNote(null);
    try {
      // Checked before reading: a huge file would hang the tablet while it is parsed.
      if (f.size > MAX_BACKUP_BYTES) throw new ValidationError('This file is too large to be a backup (over 20 MB)');
      let parsed: unknown;
      try {
        parsed = JSON.parse(await f.text());
      } catch {
        throw new ValidationError('Not a TenzPOS backup');
      }
      const r = await importBackup(deps, parsed);
      setNote({ ok: true, text: `Imported ${r.imported}, skipped ${r.skipped}` });
    } catch (err) {
      setNote({ ok: false, text: message(err) });
    } finally {
      setBusy(false);
    }
  }

  const row = (label: string, value: string) => (
    <div className="flex gap-4 py-1 text-lg">
      <dt className="w-40 text-ink-2">{label}</dt>
      <dd className="font-semibold text-ink" data-testid={`sync-${label.toLowerCase().replace(/\s+/g, '-')}`}>
        {value}
      </dd>
    </div>
  );

  return (
    <section className="space-y-4 p-6">
      <h1 className="text-3xl font-bold text-ink">{solo ? 'Your records' : 'Sync'}</h1>
      {solo && (
        <p className="text-lg text-ink-2">
          Everything is saved on this tablet. If something could not be saved, it is listed below: tap <strong>Try again</strong>.
        </p>
      )}
      {serverLink && <><dl className="rounded-2xl border border-line bg-surface p-5">
        {row('Device ID', data.settings?.deviceId || '—')}
        {row('Server URL', data.config?.url ?? 'Not set')}
        {row('Status', status ? STATE_TEXT[status.state] : 'Not set up')}
        {row('Last sync', lastSyncAt ? formatDateTimeDMY(new Date(lastSyncAt).toISOString()) : 'Never')}
        {row('Waiting', String(data.pending))}
      </dl>

      <div className="flex flex-wrap gap-3">
        <Button variant="primary" disabled={!sync.scheduler || busy} onClick={() => sync.scheduler?.syncNow()} className={btn}>
          Sync now
        </Button>
        <Button
          // Only while signed in: a signed-out or revoked device's calls would all be refused.
          disabled={!sync.transport || !sync.scheduler || !data.config || status?.state === 'signin' || busy}
          onClick={() => setConfirmResync(true)}
          className={btn}
        >
          Full resync
        </Button>
        <Button
          variant="danger"
          disabled={!sync.client || !data.config || data.pending > 0 || busy}
          onClick={() => void run(() => sync.signOut(), 'Device signed out')}
          className={btn}
        >
          Sign out device
        </Button>
        <Button disabled={busy} aria-label="Export backup" onClick={() => void run(doExport, 'Backup exported')} className={btn}>
          Export backup
        </Button>
        <Button disabled={busy} aria-label="Import backup" onClick={() => fileInput.current?.click()} className={btn}>
          Import backup
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json"
          aria-label="Backup file"
          hidden
          onChange={(e) => void doImport(e)}
        />
      </div>
      <UpdateReadiness />
      <AppUpdates />
      {data.pending > 0 && <p className={`text-lg font-medium ${errorBoxClass}`}>{unsyncedMessage(data.pending)}</p>}
      </>}
      <p role={note?.ok === false ? 'alert' : 'status'} className={`min-h-6 text-lg ${note?.ok ? 'text-success' : note ? errorBoxClass : ''}`}>
        {note?.text}
      </p>

      {serverLink && <BindForm primary={false} />}

      <Panel className="p-5 text-ink">
        <h2 className="mb-2 text-2xl font-bold">{solo ? 'Not saved' : 'Sync problems'}</h2>
        {data.problems.length === 0 ? (
          <p className="text-lg text-ink-2">None</p>
        ) : (
          <ul className="divide-y divide-line-soft" aria-label="Sync problems">
            {data.problems.map((p) => (
              <li key={p.id} className="flex min-h-14 items-center gap-3 py-2 text-lg">
                <span className="flex-1">
                  {solo ? (
                    <>A <span className="font-semibold">{p.row.kind}</span> from {formatDateTimeDMY(p.at)} could not be saved. Tap Try again.</>
                  ) : (
                    <><span className="font-semibold">{p.row.kind}</span> {p.row.recordId} — {p.row.kind === 'shift' && p.error === 'rejected: shift already open'
                      ? shiftRefused(data.settings?.outlet?.drawerSharedWith) : p.error}</>
                  )}
                </span>
                <Button
                  disabled={busy}
                  aria-label={`Dismiss ${p.row.kind} ${p.row.recordId}`}
                  onClick={() => setPinFor({ kind: 'dismiss', id: p.id! })}
                  className={btn}
                >
                  Dismiss
                </Button>
              </li>
            ))}
          </ul>
        )}
        {data.problems.length > 0 && (
          <Button disabled={busy} onClick={() => setPinFor({ kind: 'retry' })} className={`${btn} mt-2`}>
            {solo ? 'Try again' : 'Retry problems'}
          </Button>
        )}
        <h2 className="mb-2 mt-4 text-2xl font-bold">{solo ? 'Changed in two places' : 'Conflicts'}</h2>
        {data.conflicts.length === 0 ? (
          <p className="text-lg text-ink-2">None</p>
        ) : (
          <ul className="divide-y divide-line-soft" aria-label="Conflicts">
            {data.conflicts.map((c) => (
              <li key={c.id} className="min-h-12 py-2 text-lg">
                <span className="font-semibold">{c.kind}</span> {c.recordId}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {pinFor && (
        <OwnerPinDialog
          title={pinFor.kind === 'retry' ? 'Owner PIN to retry' : 'Owner PIN to dismiss'}
          onCancel={() => setPinFor(null)}
          onEntered={(pin) => {
            const action = pinFor;
            setPinFor(null);
            if (action.kind === 'retry') {
              void run(async () => `${(await retryProblems(deps, pin)).requeued} re-queued`, 'Re-queued');
            } else {
              void run(() => dismissProblem(deps, pin, action.id), 'Problem dismissed');
            }
          }}
        />
      )}

      {confirmResync && (
        <Dialog title="Full resync" onClose={() => setConfirmResync(false)}>
          <p className="mb-4 text-lg text-ink">Reload the whole catalog from the server? Sales history is kept.</p>
          <Button
            variant="primary"
            size="lg"
            onClick={() => {
              setConfirmResync(false);
              void run(() => sync.resync(), 'Full resync done');
            }}
            className="w-full text-xl"
          >
            Resync
          </Button>
        </Dialog>
      )}
    </section>
  );
}
