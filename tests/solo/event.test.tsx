import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadPlannedCounts } from '../../src/counter/services/events';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import { createPrintService } from '../../src/counter/printing/service';
import type { Deps } from '../../src/counter/services/deps';
import { openSoloDb } from '../../src/solo/database';
import { saveMode, storedMode } from '../../src/solo/modeStore';
import { SoloRoot } from '../../src/solo/SoloRoot';
import { appMode, setMode } from '../../src/shared/mode';

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'event', run: 'device' });
});
afterEach(cleanup);
afterAll(() => setMode({ edition: 'full', run: 'server' }));

const slow = { timeout: 30_000 };

async function enterPin(user: ReturnType<typeof userEvent.setup>, box: HTMLElement, pin: string) {
  for (const d of pin) await user.click(within(box).getByRole('button', { name: d }));
}

describe('the first run of a market stall on one tablet', () => {
  it('has stall-shaped steps that can be skipped and returned to, and switches to the full version and back', async () => {
    const user = userEvent.setup();
    const deps: Deps = { db: new PosDb('event-counter'), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 };
    await ensureBlankSettings(deps);
    await saveMode(deps, appMode());
    const db = await openSoloDb({ name: 'event-ui' });
    render(
      <SoloRoot deps={deps} db={db} running={null} logos={new Map()} onBack={() => undefined}
        printService={createPrintService(deps, () => { throw new Error('no printer in tests'); }, { appVersion: 'test' })} />,
    );

    expect(screen.getByRole('heading', { name: 'Name your stall and set your owner PIN' })).toBeInTheDocument();
    expect(screen.getByText('Step 1 of 8')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Stall name'), 'Kedai Aina');
    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 numbers)'), '482913');
    await user.type(screen.getByLabelText('Type the PIN again'), '482913');
    await user.click(screen.getByRole('button', { name: 'Create my stall' }));

    await screen.findByRole('heading', { name: 'Step 2 of 8: Make your quick menu' }, slow);
    const step = async (name: RegExp) => {
      await user.click(screen.getByRole('button', { name: 'All steps' }));
      await user.click(within(screen.getByRole('list', { name: 'Setup steps' })).getByRole('button', { name }));
    };
    await user.click(screen.getByRole('button', { name: 'All steps' }));
    const list = screen.getByRole('list', { name: 'Setup steps' });
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toHaveLength(8);
    expect(within(list).queryByRole('button', { name: /Add your staff/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'All steps' }));
    expect((await db.query<{ edition: string }>('select edition from settings')).rows).toEqual([{ edition: 'event' }]);

    // Every step after the first can be left for later, in the order a stall is set up.
    for (const title of ['Make your quick menu', 'Say how many you brought', 'Add your payment QR picture', 'Connect your printer']) {
      await screen.findByRole('heading', { name: new RegExp(title) }, slow);
      await user.click(await screen.findByRole('button', { name: /^(Do this later|Skip)$/ }, slow));
    }
    await screen.findByRole('heading', { name: /Set up backup/ }, slow);

    // Return to the menu, take the sample one, then say how many.
    await step(/quick menu/);
    await user.click(await screen.findByRole('button', { name: /Use a sample menu/ }, slow));
    await screen.findByRole('button', { name: 'Remove the sample menu' }, slow);
    await step(/how many you brought/);
    await user.type(await screen.findByLabelText(/How many Coffee .* did you bring\?/, {}, slow), '40');
    await user.click(screen.getByRole('button', { name: 'Save the numbers' }));
    expect(await screen.findByText(/numbers go on your event/)).toBeInTheDocument();
    expect(Object.values(await loadPlannedCounts(deps))).toEqual([40]);
    await screen.findByText('This step is done. Well done!', {}, slow);

    // Switch to the full version from the back office's Settings, and back.
    await step(/Name your stall/);
    const links = () => screen.queryAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links()).not.toContain('#/members');
    const items = async () => (await db.query('select id, name from items order by id')).rows;
    const before = await items();
    for (const [button, edition] of [['Switch to the full version', 'full'], ['Switch to Event', 'event']] as const) {
      await user.click(await screen.findByRole('button', { name: button }, slow));
      await user.click(await screen.findByRole('button', { name: 'Yes, switch' }, slow));
      await waitFor(async () => expect(await storedMode(deps, true)).toEqual({ edition, run: 'device' }), slow);
      await waitFor(() => expect(appMode().edition).toBe(edition));
      expect((await db.query<{ edition: string }>('select edition from settings')).rows).toEqual([{ edition }]);
    }
    expect(await items()).toEqual(before);

    // The counter is the event one again, and the guide ends with starting the event.
    await user.click(screen.getByRole('button', { name: 'Back to counter' }));
    await enterPin(user, await screen.findByRole('main', {}, slow), '482913');
    await screen.findByRole('heading', { name: 'Start your event' }, slow);
    await user.type(screen.getByLabelText('Event name'), 'Bazaar');
    await user.click(screen.getByRole('button', { name: 'Start event' }));
    expect(await screen.findByRole('heading', { name: 'Bazaar: day 1' }, slow)).toBeInTheDocument();
    expect((await deps.db.eventItems.toArray()).map((i) => i.brought)).toEqual([40]);
    await db.close();
  });
});
