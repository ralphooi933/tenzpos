import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SyncSettings } from '../../../src/counter/ui/screens/SyncSettings';
import { Unlock } from '../../../src/counter/ui/screens/Unlock';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import type { UpdateStatus } from '../../../src/counter/update/types';
import { testDeps } from '../helpers';

let status: UpdateStatus = { state: 'idle', lastCheckedAt: null };
const checkNow = vi.fn(async () => {});
vi.mock('../../../src/counter/ui/UpdateContext', () => ({
  useUpdateStatus: () => status,
  useUpdateActions: () => ({ checkNow, setSignedIn: () => {}, notifyReady: async () => {} }),
}));

afterEach(() => {
  cleanup();
  checkNow.mockClear();
  vi.restoreAllMocks();
});

const NATIVE = 'A new TenzPOS app is needed for update 1.0.3.';

function settings(s: UpdateStatus) {
  status = s;
  return render(
    <DepsProvider deps={testDeps()}>
      <SyncProvider initial={NO_SYNC} makeClient={() => ({}) as never}>
        <SyncSettings />
      </SyncProvider>
    </DepsProvider>,
  );
}

describe('App updates panel', () => {
  it.each<[UpdateStatus, string]>([
    [{ state: 'up-to-date', lastCheckedAt: 1 }, 'Up to date'],
    [{ state: 'checking', lastCheckedAt: null }, 'Checking for updates…'],
    [{ state: 'downloading', version: '1.0.3', lastCheckedAt: 1 }, 'Downloading update 1.0.3…'],
    [
      { state: 'ready', version: '1.0.3', lastCheckedAt: 1 },
      'Update 1.0.3 is ready. It installs the next time the tablet is locked and everything is synced.',
    ],
    [{ state: 'native-needed', version: '1.0.3', apkUrl: null, lastCheckedAt: 1 }, NATIVE],
    [{ state: 'error', lastCheckedAt: null }, "Couldn't check for updates"],
  ])('shows the status line for %j', async (s, text) => {
    settings(s);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText(/^App version /)).toBeInTheDocument();
  });

  it('shows the last checked time only when there is one', async () => {
    settings({ state: 'up-to-date', lastCheckedAt: Date.parse('2026-12-05T01:30:00Z') });
    expect(await screen.findByText(/^Last checked /)).toBeInTheDocument();
    cleanup();
    settings({ state: 'idle', lastCheckedAt: null });
    await screen.findByText('App updates');
    expect(screen.queryByText(/^Last checked /)).not.toBeInTheDocument();
  });

  it('Check for updates calls checkNow, and is disabled while checking or downloading', async () => {
    const user = userEvent.setup();
    settings({ state: 'idle', lastCheckedAt: null });
    await user.click(await screen.findByRole('button', { name: 'Check for updates' }));
    expect(checkNow).toHaveBeenCalledTimes(1);
    cleanup();
    settings({ state: 'checking', lastCheckedAt: null });
    expect(await screen.findByRole('button', { name: 'Check for updates' })).toBeDisabled();
    cleanup();
    settings({ state: 'downloading', version: '1.0.3', lastCheckedAt: 1 });
    expect(await screen.findByRole('button', { name: 'Check for updates' })).toBeDisabled();
  });

  it('offers the download with an apkUrl (opened with _system) and not without', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const user = userEvent.setup();
    settings({ state: 'native-needed', version: '1.0.3', apkUrl: 'https://x.test/a.apk', lastCheckedAt: 1 });
    await user.click(await screen.findByRole('button', { name: 'Download the new app' }));
    expect(open).toHaveBeenCalledWith('https://x.test/a.apk', '_system');
    cleanup();
    settings({ state: 'native-needed', version: '1.0.3', apkUrl: null, lastCheckedAt: 1 });
    await screen.findByText(NATIVE);
    expect(screen.queryByRole('button', { name: 'Download the new app' })).not.toBeInTheDocument();
  });
});

describe('Unlock update notice', () => {
  const unlock = (s: UpdateStatus) => {
    status = s;
    return render(
      <DepsProvider deps={testDeps()}>
        <Unlock onUnlock={() => {}} />
      </DepsProvider>,
    );
  };

  it('appears only when a new app is needed', () => {
    unlock({ state: 'native-needed', version: '1.0.3', apkUrl: null, lastCheckedAt: 1 });
    expect(screen.getByText(NATIVE)).toBeInTheDocument();
    cleanup();
    unlock({ state: 'ready', version: '1.0.3', lastCheckedAt: 1 });
    expect(screen.queryByText(/TenzPOS app is needed/)).not.toBeInTheDocument();
  });
});
