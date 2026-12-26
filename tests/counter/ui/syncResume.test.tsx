import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupabaseClient } from '@supabase/supabase-js';

const shell = vi.hoisted(() => ({
  onForeground: null as null | (() => void),
  started: 0,
  stopped: 0,
}));

vi.mock('../../../src/counter/native/platform', () => ({
  isNative: () => false,
  startNativeShell: (o: { onForeground: () => void }) => {
    shell.onForeground = o.onForeground;
    shell.started++;
    return () => {
      shell.stopped++;
    };
  },
}));
vi.mock('../../../src/counter/sync/pull', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/counter/sync/pull')>()),
  bindDevice: vi.fn(async () => ({ deviceId: 'T1' })),
}));

import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider, useSync, type SyncRuntime } from '../../../src/counter/ui/SyncContext';
import { testDeps } from '../helpers';

const fakeClient = (): SupabaseClient =>
  ({ auth: { signInWithPassword: vi.fn(async () => ({ data: {}, error: null })), signOut: vi.fn() } }) as unknown as SupabaseClient;

function BindButton() {
  const { bind } = useSync();
  return (
    <button type="button" onClick={() => void bind({ url: 'https://x.supabase.co', anonKey: 'k', email: 'a@b.c', password: 'pw' })}>
      bind
    </button>
  );
}

let syncNow: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  shell.onForeground = null;
  shell.started = 0;
  shell.stopped = 0;
  // The scheduler's own timers are not under test here.
  vi.spyOn(SyncScheduler.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(SyncScheduler.prototype, 'stop').mockImplementation(() => {});
  syncNow = vi.spyOn(SyncScheduler.prototype, 'syncNow').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mount(initial: SyncRuntime = NO_SYNC) {
  return render(
    <DepsProvider deps={testDeps()}>
      <SyncProvider initial={initial} makeClient={fakeClient}>
        <BindButton />
      </SyncProvider>
    </DepsProvider>,
  );
}

describe('native resume wiring', () => {
  it('a resume with no tablet bound yet syncs nothing and does not throw', () => {
    mount();
    expect(shell.started).toBe(1);
    act(() => shell.onForeground?.());
    expect(syncNow).not.toHaveBeenCalled();
  });

  it('a tablet bound after start-up resyncs on resume, on the scheduler that exists now', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'bind' }));
    await vi.waitFor(() => expect(SyncScheduler.prototype.start).toHaveBeenCalled());
    act(() => shell.onForeground?.());
    expect(syncNow).toHaveBeenCalledTimes(1);
    // The shell was started once, not restarted for the new scheduler.
    expect(shell.started).toBe(1);
  });

  it('a tablet already bound at start-up resyncs on resume', () => {
    const scheduler = new SyncScheduler(testDeps(), { /* unused */ } as never, { appVersion: '1' });
    mount({ config: { url: 'u', anonKey: 'k' }, client: fakeClient(), transport: {} as never, scheduler });
    act(() => shell.onForeground?.());
    expect(syncNow).toHaveBeenCalledTimes(1);
  });

  it('stops the native shell on unmount', () => {
    const { unmount } = mount();
    unmount();
    expect(shell.stopped).toBeGreaterThanOrEqual(1);
  });
});
