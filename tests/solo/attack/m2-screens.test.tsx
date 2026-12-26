// Attack: a first-screen tab left open, backup copies without a PIN, and what the computer version says about backup.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { BackupStep } from '../../../src/solo/BackupStep';
import { webPlatform } from '../../../src/solo/backup/platform';
import { BackupService } from '../../../src/solo/backup/service';
import { BackupHealth } from '../../../src/solo/backup/ui/BackupHealth';
import { BackupProvider } from '../../../src/solo/backup/ui/context';
import { saveMode, storedMode } from '../../../src/solo/modeStore';
import { setMode } from '../../../src/shared/mode';

// Only what the server start would draw is replaced; the choice itself is the app's own code.
vi.mock('../../../src/counter/ui/App', () => ({ App: () => <p>server counter</p> }));
vi.mock('../../../src/counter/db/seed', async (real) => ({ ...(await real<object>()), bootstrapLocal: async () => undefined }));

const deps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
beforeEach(() => setMode({ edition: 'full', run: 'device' }));
afterEach(cleanup);

describe('two tabs', () => {
  it('[S7] a tab left on the first question cannot switch away from a shop made in another tab', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async () => undefined } });
    document.body.innerHTML = '<div id="root"></div>';
    await act(async () => void (await import('../../../src/main')));
    await screen.findByText('What will you use TenzPOS for?');
    // Meanwhile, in another tab, the shop is made and used.
    const other = deps('bakery-pos');
    await saveMode(other, { edition: 'full', run: 'device' });
    await other.db.staff.put({ id: 'o', name: 'Aina', role: 'owner', active: true, pin: { salt: '', hash: '', iterations: 1 } as never });
    await other.db.sales.put({ id: 's1', requestId: 'r1', receiptNo: 'T1-000001' } as never);
    // Back in the first tab.
    await userEvent.click(screen.getByText('A shop or restaurant'));
    await userEvent.click(await screen.findByText('On a server'));
    await waitFor(() => expect(document.body.textContent).not.toContain('Where should your shop'));
    expect(await storedMode(other, true)).toMatchObject({ run: 'device' });
  });
});

describe('backup screens', () => {
  async function computerShop(name: string) {
    const d = deps(name);
    const service = new BackupService(d, {} as never, webPlatform(), { iterations: 1000 });
    await service.setMethod('file');
    await service.setPassword('kedai aina 2026', 'nama kucing');
    return { d, service };
  }

  it('[S8] sending a copy of the whole shop asks for the owner', async () => {
    const { service } = await computerShop('m2-share');
    const share = vi.spyOn(service, 'shareCopy').mockResolvedValue({ createdAt: new Date().toISOString() });
    const askOwner = vi.fn(async () => false); // nobody here knows the owner PIN
    render(<BackupProvider value={{ service, askOwner, openRestore: () => undefined }}><BackupStep /></BackupProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'Send a copy' }));
    await waitFor(() => expect(share.mock.calls.length + askOwner.mock.calls.length).toBeGreaterThan(0));
    expect(share).not.toHaveBeenCalled();
  });

  it('[S8] a cashier cannot mark a copy as safely stored', async () => {
    const { service } = await computerShop('m2-confirm');
    vi.spyOn(service, 'shareCopy').mockResolvedValue({ createdAt: new Date().toISOString() });
    render(<BackupProvider value={{ service, askOwner: async () => false, openRestore: () => undefined }}><BackupStep /></BackupProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'Send a copy' }));
    const yes = await screen.findByRole('button', { name: 'Yes, it is saved' }).catch(() => null);
    if (yes) await userEvent.click(yes);
    await new Promise((r) => setTimeout(r, 200));
    expect((await service.state()).lastGoodAt).toBeNull();
  });

  it('[S12] on a computer, where nothing backs up by itself, does not promise automatic backup', async () => {
    const { d, service } = await computerShop('m2-words');
    await service.confirmShared({ createdAt: new Date().toISOString() });
    // The next day the browser has forgotten the key.
    const next = new BackupService(d, {} as never, webPlatform(), { iterations: 1000 });
    await next.load();
    render(<BackupHealth service={next} onSetup={() => undefined} />);
    await screen.findByText(/Last backup/);
    expect(document.body.textContent).not.toMatch(/automatic backup/i);
  });
});
