// What the owner sees: the guide's backup step, the health line and banner, and restoring (with the RESTORE confirmation).
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import { createPrintService } from '../../src/counter/printing/service';
import type { Deps } from '../../src/counter/services/deps';
import { memoryVault, webPlatform, type BackupPlatform } from '../../src/solo/backup/platform';
import { BackupService, emptyState, STATE_KEY } from '../../src/solo/backup/service';
import { BackupHealth } from '../../src/solo/backup/ui/BackupHealth';
import { RestoreScreen } from '../../src/solo/backup/ui/RestoreScreen';
import { BackupStep, WARNING } from '../../src/solo/BackupStep';
import { BackupProvider } from '../../src/solo/backup/ui/context';
import { CLEARING_DELETES_SHOP } from '../../src/solo/persist';
import { openSoloDb, pendingRestore } from '../../src/solo/database';
import { FirstChoice } from '../../src/solo/FirstChoice';
import { SoloRoot } from '../../src/solo/SoloRoot';
import { setMode } from '../../src/shared/mode';
import { fakeDrive } from './fakeDrive';

// These screens are the tablet's; `on.computer` shows them as in a computer's browser.
const on = vi.hoisted(() => ({ computer: false }));
vi.mock('../../src/counter/native/platform', async (original) => ({
  ...(await original<typeof import('../../src/counter/native/platform')>()),
  onComputer: () => on.computer,
  deviceWord: () => (on.computer ? 'computer' : 'tablet'),
}));

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});
afterEach(() => {
  cleanup();
  on.computer = false;
});
afterAll(() => setMode({ edition: 'full', run: 'server' }));

const realDeps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
const slow = { timeout: 30_000 };
// Not the shop's name and a year: the screen refuses that (it is in the file's readable header).
const PASSWORD = 'roti canai pagi 2026';
const saved: Uint8Array[] = [];
const platform: BackupPlatform = {
  vault: memoryVault(),
  google: null,
  files: { canAutoSave: true, save: async (_n, b) => void saved.push(b), share: async () => undefined, list: async () => [], remove: async () => undefined },
};

async function enterPin(user: ReturnType<typeof userEvent.setup>, box: HTMLElement, pin: string) {
  for (const d of pin) await user.click(within(box).getByRole('button', { name: d }));
}

let db: Awaited<ReturnType<typeof openSoloDb>>;
let deps: Deps;

describe('backup in the setup guide, then restore', () => {
  it('chooses a place, sets a password with the warning, makes the first backup and shows it on the counter', async () => {
    const user = userEvent.setup();
    deps = realDeps('bui');
    await ensureBlankSettings(deps);
    db = await openSoloDb({ name: 'bui' });
    render(
      <SoloRoot deps={deps} db={db} running={null} logos={new Map()} onBack={() => undefined} platform={platform}
        printService={createPrintService(deps, () => { throw new Error('no printer'); }, { appVersion: 'test' })} />,
    );
    // The first screen of the on-device shop also offers a restore.
    expect(screen.getByRole('button', { name: 'Restore my shop from a backup' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Shop name'), 'Kedai Aina');
    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 numbers)'), '482913');
    await user.type(screen.getByLabelText('Type the PIN again'), '482913');
    await user.click(screen.getByRole('button', { name: 'Create my shop' }));

    await screen.findByRole('heading', { name: 'Setup guide' }, slow);
    const list = screen.getByRole('list', { name: 'Setup steps' });
    await user.click(within(list).getByRole('button', { name: /Set up backup/ }));
    await screen.findByText(WARNING);
    expect(screen.getByText('Not available in this build.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Google Drive/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Make my first backup' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /A file/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /A file ✓/ })).toBeInTheDocument());
    await user.type(screen.getByLabelText(/^Backup password \(8/), PASSWORD);
    await user.type(screen.getByLabelText('Type the password again'), PASSWORD);
    await user.type(screen.getByLabelText('Hint to remind you (optional)'), 'the shop');
    await user.click(screen.getByRole('button', { name: 'Save password' }));
    await screen.findByText('Password set ✓', {}, slow);
    await user.click(screen.getByRole('button', { name: 'Show my backup password hint' }));
    expect(screen.getByText('Your hint: the shop')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Make my first backup' }));
    await screen.findByRole('button', { name: 'Back up now' }, slow);
    expect(saved).toHaveLength(1);
    await waitFor(() => expect(within(list).getByRole('button', { name: /Set up backup/ })).toHaveTextContent('Done'));

    await user.click(screen.getByRole('button', { name: 'Go to the counter' }));
    await enterPin(user, await screen.findByRole('main', {}, slow), '482913');
    await waitFor(() => expect(screen.getByRole('status', { name: 'Backup' })).toHaveTextContent(/Last backup: today \d\d:\d\d ✓/), slow);
    expect(JSON.stringify(await deps.db.meta.toArray())).not.toContain(PASSWORD);
  });

  it('restores over a shop only with the right password, the owner PIN and the word RESTORE', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const onBegin = vi.fn(() => () => undefined);
    render(<RestoreScreen deps={deps} platform={platform} existing onCancel={() => undefined} onDone={onDone} onBegin={onBegin} options={{ db: { name: 'bui' } }} />);
    expect(screen.getByRole('button', { name: 'From Google Drive' })).toBeDisabled();

    await user.upload(screen.getByLabelText(/From a file/), new File(['not a backup'], 'x.tenzpos'));
    await screen.findByText(/not a TenzPOS backup/);

    await user.upload(screen.getByLabelText(/From a file/), new File([saved[0] as Uint8Array<ArrayBuffer>], 'a.tenzpos'));
    await screen.findByLabelText('Backup password', {}, slow);
    await user.click(screen.getByRole('button', { name: 'Show my backup password hint' }));
    expect(screen.getByText('Your hint: the shop')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Backup password'), 'wrong password');
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByText(/not the backup password/, {}, slow);

    await user.clear(screen.getByLabelText('Backup password'));
    await user.type(screen.getByLabelText('Backup password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByRole('form', { name: 'Confirm restore' }, slow);
    const go = screen.getByRole('button', { name: 'Restore my shop' });
    expect(go).toBeDisabled();
    await user.type(screen.getByLabelText('Owner PIN'), '111222');
    await user.type(screen.getByLabelText('Type RESTORE to go ahead'), 'restore');
    expect(go).toBeDisabled();
    await user.clear(screen.getByLabelText('Type RESTORE to go ahead'));
    await user.type(screen.getByLabelText('Type RESTORE to go ahead'), 'RESTORE');
    await user.click(go);
    await screen.findByText('That is not the owner PIN.', {}, slow);
    expect(onBegin).not.toHaveBeenCalled();
    expect(await pendingRestore('bui')).toBeUndefined();

    await user.clear(screen.getByLabelText('Owner PIN'));
    await user.type(screen.getByLabelText('Owner PIN'), '482913');
    await user.click(screen.getByRole('button', { name: 'Restore my shop' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled(), slow);
    expect(onBegin).toHaveBeenCalled();
    expect(await pendingRestore('bui')).toBeTruthy();
    await db.close();
  });

  it('restores on a new tablet from Google Drive without asking for a PIN', async () => {
    const user = userEvent.setup();
    const drive = fakeDrive();
    const fresh = realDeps('bui-new');
    await ensureBlankSettings(fresh);
    const { DriveClient } = await import('../../src/solo/backup/drive');
    await new DriveClient(drive.tokens, { fetch: drive.fetch }).upload(saved[0] as Uint8Array<ArrayBuffer>, {
      name: 'a.tenzpos', shopId: 's', shopName: 'Kedai Aina', createdAt: new Date().toISOString(),
    });
    const onDone = vi.fn();
    render(
      <RestoreScreen deps={fresh} platform={{ ...platform, google: drive.tokens }} existing={false} onCancel={() => undefined}
        onDone={onDone} options={{ db: { name: 'bui-new' }, drive: { fetch: drive.fetch } }} />,
    );
    await user.click(screen.getByRole('button', { name: 'From Google Drive' }));
    const list = await screen.findByRole('list', { name: 'Backups in Google Drive' });
    await user.click(within(list).getByRole('button', { name: /Kedai Aina · today/ }));
    await user.type(await screen.findByLabelText('Backup password', {}, slow), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByRole('form', { name: 'Confirm restore' }, slow);
    expect(screen.queryByLabelText('Owner PIN')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore my shop' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled(), slow);
    expect(await pendingRestore('bui-new')).toBeTruthy();
  });

  it('offers the restore on the very first screen', async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    render(<FirstChoice onChoose={() => undefined} onRestore={onRestore} />);
    await user.click(screen.getByRole('button', { name: /Restore my shop from a backup/ }));
    expect(onRestore).toHaveBeenCalled();
  });
});

describe('on a computer', () => {
  it('offers a file, says Google Drive is not there yet, and warns about clearing browsing data', async () => {
    on.computer = true;
    const service = new BackupService(realDeps('bui-computer'), undefined as never, webPlatform());
    render(
      <BackupProvider value={{ service, askOwner: async () => true, openRestore: () => undefined }}>
        <BackupStep />
      </BackupProvider>,
    );
    expect(await screen.findByText(CLEARING_DELETES_SHOP)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Google Drive.*Not available on a computer yet/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /A file.*USB stick/ })).toBeEnabled();
    expect(document.body.textContent).not.toContain('tablet');
  });
});

describe('the backup banner', () => {
  it('is quiet when fresh, yellow after 2 days and red after 7, with Back up now', async () => {
    const user = userEvent.setup();
    const health = realDeps('bui-health');
    const service = new BackupService(health, undefined as never, webPlatform());
    const onSetup = vi.fn();
    const show = async (days: number) => {
      const at = new Date(Date.now() - days * 86_400_000).toISOString();
      await health.db.meta.put({ key: STATE_KEY, value: { ...emptyState(at), lastGoodAt: at } });
    };
    await show(1);
    render(<BackupHealth service={service} onSetup={onSetup} />);
    expect(await screen.findByRole('status', { name: 'Backup' })).toHaveTextContent('Last backup:');
    await show(3);
    const warn = await screen.findByRole('alert', { name: 'Backup' });
    expect(warn).toHaveTextContent('more than 2 days');
    expect(warn.className).toContain('border-warn');
    await show(8);
    await waitFor(() => expect(screen.getByRole('alert', { name: 'Backup' }).className).toContain('border-danger'));
    await user.click(screen.getByRole('button', { name: 'Back up now' }));
    // Nothing is set up yet, so one tap opens the backup step.
    expect(onSetup).toHaveBeenCalled();
  });
});
