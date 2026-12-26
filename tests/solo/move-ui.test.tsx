// The "Move this shop to a server" screens: the steps, cancel, return, and the owner's PIN.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SoloRoot, startCounter, type Running } from '../../src/solo/SoloRoot';
import { BackupService } from '../../src/solo/backup/service';
import { BackupProvider } from '../../src/solo/backup/ui/context';
import { loadMove, saveMove } from '../../src/solo/move/move';
import { cleanAddress, describeDifference, MoveScreen } from '../../src/solo/move/MoveScreen';
import { removeOldCopy } from '../../src/solo/move/oldCopy';
import { openSoloDb } from '../../src/solo/database';
import { OldCopy } from '../../src/counter/ui/screens/OldCopy';
import { DepsProvider } from '../../src/counter/ui/DepsContext';
import { loadShop } from '../../src/solo/shop';
import { MoveError } from '../../src/solo/move/server';
import { billWithPhoto, fakeServer, otherShopsServer, populatedSolo, setup, type FakeServer, type Solo } from './move-kit';

let solo: Solo;
let server: PGlite;

beforeAll(async () => {
  setup();
  solo = await populatedSolo();
  server = await otherShopsServer();
});

const platform = () => ({ files: { canAutoSave: false }, google: null }) as never;

function show(link: FakeServer, extra: Partial<Parameters<typeof MoveScreen>[0]> = {}) {
  const backup = new BackupService(solo.deps, solo.db, platform());
  const props = {
    deps: solo.deps, db: solo.db, shop: solo.shop, backup, flush: async () => {}, hold: async () => () => {},
    onClose: vi.fn(), onSwitched: vi.fn(), hosted: link.address, makeServer: () => link, doSwitch: vi.fn(async () => {}), ...extra,
  };
  const view = render(
    <BackupProvider value={{ service: backup, askOwner: async () => true, openRestore: () => {} }}>
      <MoveScreen {...props} />
    </BackupProvider>,
  );
  return { ...view, props, backup };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name }, { timeout: 60_000 });
const backupMade = async () => {
  const state = { key: 'soloBackup', value: { since: new Date().toISOString(), lastGoodAt: new Date(Date.now() + 1000).toISOString() } };
  await solo.deps.db.meta.put(state);
};

afterEach(cleanup);

describe('moving, step by step', () => {
  it('asks for a fresh backup, can be cancelled, and can be opened again', async () => {
    const user = userEvent.setup();
    const link = await fakeServer(server);
    const first = show(link);
    expect(await screen.findByText(/Nothing on this tablet changes until the very last button/)).toBeTruthy();
    await user.click(await button('Start'));
    expect((await button('Next')).hasAttribute('disabled')).toBe(true);
    await backupMade();
    first.unmount();

    // Closed and opened again: the steps before the switch are walked again, with nothing lost.
    const again = show(link);
    await user.click(await button('Start'));
    await waitFor(async () => expect((await button('Next')).hasAttribute('disabled')).toBe(false));
    await user.click(await button(/Cancel the move/));
    await waitFor(() => expect(again.props.onClose).toHaveBeenCalled());
    expect(await loadMove(solo.deps)).toBeNull();
  });

  it('signs up, copies, checks and switches', async () => {
    const user = userEvent.setup();
    const link = await fakeServer(server);
    link.pairCode = async () => 'CODE';
    const paired = vi.spyOn(await import('../../src/solo/move/move'), 'pairTablet').mockResolvedValue({ email: 'a@b.c', password: 'pw' });
    const { props } = show(link);
    await user.click(await button('Start'));
    await backupMade();
    await user.click(await button('Next'));
    await user.click(await button('Sign in'));
    expect(await screen.findByRole('alert', { name: '' })).toBeTruthy();
    await user.type(screen.getByLabelText('Your email'), 'aina@example.com');
    await user.type(screen.getByLabelText('Password (8 or more)'), 'a long password');
    await user.click(await button(/create my account/));
    const copy = await button('Copy my shop');
    expect(copy.hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('checkbox'));
    await user.click(copy);
    expect(await screen.findByText(/Copied and checked/, {}, { timeout: 120_000 })).toBeTruthy();
    expect((await loadMove(solo.deps))?.finishing).toBe(true);
    expect(props.doSwitch).not.toHaveBeenCalled();
    await user.click(await button('Switch this tablet'));
    await waitFor(() => expect(props.onSwitched).toHaveBeenCalled(), { timeout: 60_000 });
    expect(props.doSwitch).toHaveBeenCalledWith(expect.objectContaining({ login: { email: 'a@b.c', password: 'pw' } }));
    paired.mockRestore();
  });

  it('offers the tablet login by hand when the server cannot make one, and says a failed switch changed nothing', async () => {
    const user = userEvent.setup();
    const link = await fakeServer(server);
    await solo.deps.db.meta.delete('soloMove');
    const resume = vi.fn();
    show(link, { hold: async () => resume, doSwitch: vi.fn(async () => { throw new Error('no'); }) });
    await user.click(await button('Start'));
    await backupMade();
    await user.click(await button('Next'));
    await user.type(screen.getByLabelText('Your email'), 'aina@example.com');
    await user.type(screen.getByLabelText('Password (8 or more)'), 'a long password');
    await user.click(await button('Sign in'));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(await button('Copy my shop'));
    await user.click(await button('Switch this tablet'));
    expect(await screen.findByRole('group', { name: 'Tablet login' }, { timeout: 60_000 })).toBeTruthy();
    // The login made by hand has to exist on the server before it can be added.
    const email = `till-${crypto.randomUUID()}@server.test`;
    await server.query('insert into auth.users (id, email) values ($1, $2)', [crypto.randomUUID(), email]);
    await user.type(screen.getByLabelText('Tablet login email'), email);
    await user.type(screen.getByLabelText('Tablet login password'), 'secret');
    await user.click(await button('Switch this tablet'));
    await waitFor(() => expect(resume).toHaveBeenCalled(), { timeout: 60_000 });
    expect(screen.getByText(/Nothing on this tablet has changed/)).toBeTruthy();
  });

  it('sends the photos after the switch, and lets the owner leave the rest for later', async () => {
    const user = userEvent.setup();
    await billWithPhoto(solo, '2024-01-05');
    const link = await fakeServer(server);
    link.pairCode = async () => 'CODE';
    const paired = vi.spyOn(await import('../../src/solo/move/move'), 'pairTablet').mockResolvedValue({ email: 'a@b.c', password: 'pw' });
    await solo.deps.db.meta.delete('soloMove');
    const leaveCounter = vi.fn();
    const { props } = show(link, { leaveCounter });
    await user.click(await button('Start'));
    await backupMade();
    await user.click(await button('Next'));
    await user.type(screen.getByLabelText('Your email'), 'aina@example.com');
    await user.type(screen.getByLabelText('Password (8 or more)'), 'a long password');
    await user.click(await button('Sign in'));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(await button('Copy my shop'));
    await button('Switch this tablet');
    expect(link.calls).not.toContain('bo_import_photo');
    link.fail = (name) => (name === 'bo_import_photo' ? new MoveError('Cannot reach the server.') : null);
    await user.click(await button('Switch this tablet'));
    expect(await screen.findByText(/1 photos are not on the server yet\. Cannot reach/, {}, { timeout: 60_000 })).toBeTruthy();
    expect(props.doSwitch).toHaveBeenCalled();
    expect(leaveCounter).toHaveBeenCalled();
    expect(props.onSwitched).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Cancel the move/ })).toBeNull();
    expect(await button('Start selling')).toBeTruthy();
    link.fail = null;
    await user.click(await button('Try again'));
    await waitFor(() => expect(props.onSwitched).toHaveBeenCalled(), { timeout: 60_000 });
    paired.mockRestore();
  });

  it('only takes secure server addresses, and says differences in words', () => {
    expect(cleanAddress('abc.supabase.co/')).toBe('https://abc.supabase.co');
    expect(cleanAddress('http://localhost:54321')).toBe('http://localhost:54321');
    for (const bad of ['', 'http://shop.example', 'https://user:pw@shop.example', 'ftp://x', 'not a url']) expect(cleanAddress(bad), bad).toBeNull();
    expect(describeDifference({ key: 'sales.total_sen', tablet: 1234, server: 0 })).toBe('Total of all sales: this tablet has RM 12.34, the server has RM 0.00');
    expect(describeDifference({ key: 'rows.sale_lines', tablet: 2, server: 1 })).toBe('Number of sale lines: this tablet has 2, the server has 1');
  });
});

describe('where it is opened', () => {
  it('is in the counter’s Settings and needs the owner’s PIN', async () => {
    const user = userEvent.setup();
    const db = solo.db;
    const running: Running = await startCounter(solo.deps, db, (await loadShop(db))!);
    await solo.deps.db.meta.put({ key: 'soloMove', value: { startedAt: new Date().toISOString(), finishing: true } });
    const printService = { print: async () => {}, status: () => 'none', subscribe: () => () => {} } as never;
    render(<SoloRoot deps={solo.deps} db={db} running={running} logos={new Map()} printService={printService} platform={platform()} onBack={() => {}} />);
    // An unfinished move is offered again, behind the owner's PIN.
    expect(await screen.findByRole('dialog', { name: 'Owner PIN' }, { timeout: 60_000 })).toBeTruthy();
    expect(screen.queryByText('Move this shop to a server', { selector: 'h1' })).toBeNull();
    const pad = within(screen.getByRole('dialog', { name: 'Owner PIN' }));
    for (const digit of '482913') await user.click(pad.getByRole('button', { name: digit }));
    expect(await screen.findByRole('heading', { name: 'Move this shop to a server' }, { timeout: 60_000 })).toBeTruthy();
  });

  it('offers to remove the old copy only on a tablet that moved, and only after typing REMOVE', async () => {
    const user = userEvent.setup();
    const view = () => render(<DepsProvider deps={solo.deps}><OldCopy /></DepsProvider>);
    await solo.deps.db.meta.delete('soloMoved');
    const none = view();
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.queryByRole('button', { name: 'Remove the old copy' })).toBeNull();
    none.unmount();
    await solo.deps.db.meta.put({ key: 'soloMoved', value: { at: new Date().toISOString() } });
    view();
    const remove = await button('Remove the old copy');
    expect(remove.hasAttribute('disabled')).toBe(true);
    await user.type(screen.getByLabelText('Type REMOVE to confirm'), 'remove');
    expect(remove.hasAttribute('disabled')).toBe(false);
  });

  it('keeps the old copy while photos are only there, unless the owner gives them up, and offers to send them', async () => {
    const user = userEvent.setup();
    const link = await fakeServer(server);
    const send = vi.spyOn(await import('../../src/solo/move/leftBehind'), 'sendOldPhotos')
      .mockResolvedValueOnce({ left: 1, problem: 'Cannot reach the server.' }).mockResolvedValueOnce(null);
    await solo.deps.db.meta.put({ key: 'soloMoved', value: { at: new Date().toISOString(), url: link.address.url, anonKey: 'anon', shop: crypto.randomUUID(), photosLeft: 2 } });
    render(<DepsProvider deps={solo.deps}><OldCopy makeServer={() => link} /></DepsProvider>);
    const remove = await button('Remove the old copy');
    await user.type(screen.getByLabelText('Type REMOVE to confirm'), 'REMOVE');
    expect(remove.hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /I give up the 2 photos/ }));
    expect(remove.hasAttribute('disabled')).toBe(false);
    await user.type(screen.getByLabelText('Your email'), 'aina@example.com');
    await user.type(screen.getByLabelText('Password'), 'a long password');
    await user.click(await button('Send the photos that are left'));
    expect(await screen.findByText(/1 photos are not on the server yet/)).toBeTruthy();
    // The owner is signed out after every try, the failed one too.
    const signOuts = () => link.calls.filter((c) => c === 'signOut').length;
    await waitFor(() => expect(signOuts()).toBe(1));
    await user.type(screen.getByLabelText('Password'), 'a long password');
    await user.click(await button('Send the photos that are left'));
    expect(await screen.findByText('The server has what was sent.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
    expect((await solo.deps.db.meta.get('soloMoved'))?.value).toMatchObject({ photosLeft: 0 });
    await waitFor(() => expect(signOuts()).toBe(2));
    send.mockRestore();
  });

  it('stops sending and signs the owner out when the screen is closed', async () => {
    const user = userEvent.setup();
    const link = await fakeServer(server);
    let stopped: AbortSignal | undefined;
    let finish = () => {};
    const send = vi.spyOn(await import('../../src/solo/move/leftBehind'), 'sendOldPhotos').mockImplementation((a) => {
      stopped = a.signal;
      return new Promise((done) => (finish = () => done({ left: 1, problem: 'Stopped.' })));
    });
    await solo.deps.db.meta.put({ key: 'soloMoved', value: { at: 'x', url: link.address.url, anonKey: 'anon', shop: crypto.randomUUID(), photosLeft: 1 } });
    const view = render(<DepsProvider deps={solo.deps}><OldCopy makeServer={() => link} /></DepsProvider>);
    await user.type(await screen.findByLabelText('Your email'), 'aina@example.com');
    await user.type(screen.getByLabelText('Password'), 'a long password');
    await user.click(await button('Send the photos that are left'));
    await waitFor(() => expect(stopped).toBeDefined());
    view.unmount();
    expect(stopped!.aborted).toBe(true);
    finish();
    await waitFor(() => expect(link.calls).toContain('signOut'));
    send.mockRestore();
  });

  it('removes the old on-device copy only when asked', async () => {
    const name = 'old-copy';
    const db = await openSoloDb({ name });
    await db.close();
    expect((await indexedDB.databases()).map((d) => d.name)).toContain(`${name}-meta`);
    await removeOldCopy(name);
    expect((await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith(name))).toEqual([]);
    await saveMove(solo.deps, {});
  });
});
