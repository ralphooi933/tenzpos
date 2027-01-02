import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import { createPrintService } from '../../src/counter/printing/service';
import type { Deps } from '../../src/counter/services/deps';
import { openSoloDb } from '../../src/solo/database';
import { FirstChoice } from '../../src/solo/FirstChoice';
import { storedMode, saveMode } from '../../src/solo/modeStore';
import { loadShop } from '../../src/solo/shop';
import { SoloRoot, startCounter } from '../../src/solo/SoloRoot';
import { setMode } from '../../src/shared/mode';

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});
afterEach(cleanup);
afterAll(() => setMode({ edition: 'full', run: 'server' }));

const realDeps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
const slow = { timeout: 30_000 };
const mount = (deps: Deps, db: Awaited<ReturnType<typeof openSoloDb>>, running: Parameters<typeof SoloRoot>[0]['running']) =>
  render(
    <SoloRoot deps={deps} db={db} running={running} logos={new Map()} onBack={() => undefined}
      printService={createPrintService(deps, () => { throw new Error('no printer in tests'); }, { appVersion: 'test' })} />,
  );

async function enterPin(user: ReturnType<typeof userEvent.setup>, box: HTMLElement, pin: string) {
  for (const d of pin) await user.click(within(box).getByRole('button', { name: d }));
}

describe('the first-run choice', () => {
  it('asks two questions, gives the event layout for a stall, and is asked once', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    render(<FirstChoice onChoose={onChoose} />);
    await user.click(screen.getByRole('button', { name: /An event or market stall/ }));
    expect(screen.queryByText(/coming soon/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /On this device \(free\)/ }));
    expect(onChoose).toHaveBeenCalledWith({ edition: 'event', run: 'device' });

    const deps = realDeps('ui-choice');
    expect(await storedMode(deps, true)).toBeNull();
    expect(await storedMode(deps, false)).toEqual({ edition: 'full', run: 'server' });
    await saveMode(deps, { edition: 'full', run: 'device' });
    expect(await storedMode(deps, true)).toEqual({ edition: 'full', run: 'device' });

    // A tablet that was already bound to a server before the choice existed is never asked.
    const bound = realDeps('ui-bound');
    await bound.db.meta.put({ key: 'syncConfig', value: { url: 'https://x.supabase.co', anonKey: 'k' } });
    expect(await storedMode(bound, true)).toEqual({ edition: 'full', run: 'server' });
  });
});

describe('the setup guide and the back office on the device', () => {
  it('is skipped, left, taken up again after a restart, and hides what needs a server', async () => {
    const user = userEvent.setup();
    let deps = realDeps('ui-counter');
    await ensureBlankSettings(deps);
    const db = await openSoloDb({ name: 'ui' });
    const first = mount(deps, db, null);

    await user.type(screen.getByLabelText('Shop name'), 'Kedai Aina');
    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 numbers)'), '482913');
    await user.type(screen.getByLabelText('Type the PIN again'), '482913');
    await user.click(screen.getByRole('button', { name: 'Create my shop' }));

    // The setup is a bar over the real pages, and no PIN is asked: it starts on the menu.
    await screen.findByRole('heading', { name: 'Step 2 of 7: Add your menu' }, slow);
    await screen.findByRole('heading', { name: 'Items' }, slow);
    expect(document.documentElement.dataset.setup).toBe('items');
    // A sample menu does the step, and the way on is offered.
    await user.click(await screen.findByRole('button', { name: /Use a sample menu/ }));
    await screen.findByText('This step is done. Well done!', {}, slow);
    expect(document.documentElement.dataset.setup).toBeUndefined();
    await user.click(await screen.findByRole('button', { name: 'Remove the sample menu' }, slow));
    await screen.findByRole('button', { name: /Upload my menu/ }, slow);
    await user.click(await screen.findByRole('button', { name: 'Do this later' }, slow));

    // Adding staff leaves the person where they are.
    await screen.findByRole('heading', { name: 'Step 3 of 7: Add your staff (optional)' }, slow);
    await user.type(await screen.findByLabelText('Name', {}, slow), 'Siti');
    await user.type(screen.getByLabelText('PIN'), '735184');
    await user.click(screen.getByRole('button', { name: 'Add staff' }));
    await screen.findByText('This step is done. Well done!', {}, slow);
    await user.click(screen.getByRole('button', { name: 'Next step' }));
    await screen.findByRole('heading', { name: 'Step 4 of 7: Connect your printer (optional)' }, slow);
    await screen.findByRole('heading', { name: 'Set up your printer' }, slow);
    await user.click(screen.getByRole('button', { name: 'All steps' }));
    const list = screen.getByRole('list', { name: 'Setup steps' });
    expect(within(list).getByRole('button', { name: /Add your menu/ })).toHaveTextContent('Later');
    expect(within(list).getByRole('button', { name: /Name your shop/ })).toHaveTextContent('Done');
    first.unmount();

    // The app is closed and opened again: straight to the counter, and the guide is where it was.
    deps.db.close();
    deps = realDeps('ui-counter');
    const shop = (await loadShop(db))!;
    mount(deps, db, await startCounter(deps, db, shop));
    const pinScreen = await screen.findByRole('main', {}, slow);
    expect(screen.queryByRole('button', { name: 'Setup guide' })).not.toBeInTheDocument();
    await enterPin(user, pinScreen, '482913');
    await user.click(await screen.findByRole('button', { name: 'Setup guide' }, slow));
    // One PIN, and the setup is where it was left.
    await enterPin(user, await screen.findByRole('dialog', { name: 'Owner or manager PIN' }), '482913');
    await screen.findByRole('heading', { name: 'Step 4 of 7: Connect your printer (optional)' }, slow);
    await screen.findByRole('heading', { name: 'Set up your printer' }, slow);
    await user.click(screen.getByRole('button', { name: 'No printer now, do this later' }));
    await screen.findByRole('heading', { name: 'Step 5 of 7: Set up backup' }, slow);
    await screen.findByRole('heading', { name: 'Backup' }, slow);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Closing the setup leaves the person in the back office, which shows only what a single device has.
    await user.click(screen.getByRole('button', { name: 'Close setup' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Setup' })).not.toBeInTheDocument());
    const links = screen.getAllByRole('link', { hidden: true }).map((a) => a.getAttribute('href'));
    expect(links).toContain('#/catalog');
    expect(links).toContain('#/settings/backup');
    for (const hidden of ['#/devices', '#/team', '#/billing', '#/settings/qr', '#/settings/outlets', '#/stock/transfers']) {
      expect(links).not.toContain(hidden);
    }

    // Typing a hidden screen's address shows the first screen, which carries the checklist and the reminder.
    window.location.hash = '#/billing';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByRole('heading', { name: 'Home' }, slow);
    expect(await screen.findByText('Still to do', {}, slow)).toBeInTheDocument();
    // The back-office home shows the backup line too.
    expect(await screen.findByRole('status', { name: 'Backup' }, slow)).toHaveTextContent('No backup yet');
    expect(screen.queryByText('Tablets')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hide this reminder' }));
    expect(screen.queryByText('Still to do')).not.toBeInTheDocument();

    window.location.hash = '#/settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    // In a browser (not the Android app) the words are the computer's, with the warning about clearing browsing data.
    await screen.findByRole('heading', { name: 'Space on this computer' }, slow);
    expect(screen.getByText(/Never clear this browser/)).toBeInTheDocument();
    expect(screen.queryByText('Report email and send time')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to counter' }));
    // Going back to the counter ends it: the next time asks again.
    await user.click(await screen.findByRole('button', { name: 'Back office' }, slow));
    await screen.findByRole('dialog', { name: 'Owner or manager PIN' });
    await db.close();
  });
});
