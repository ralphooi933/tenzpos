import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { pushOutbox } from '../../../src/counter/sync/push';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import { classifySyncError, SuspendedSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { updateReadiness } from '../../../src/counter/sync/updateGate';
import { SuspendedBanner, syncBadgeText } from '../../../src/counter/ui/components/SyncBadge';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { SUSPENDED_TEXT, syncErrorMessage } from '../../../src/counter/ui/syncMessages';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { testDeps } from '../helpers';
import { FakeTimers } from './fakeTimers';
import { stubTransport } from './stubClient';

afterEach(cleanup);

const pgError = (status: number, message: string, code: string) =>
  new Response(JSON.stringify({ code, message, details: null, hint: null }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('subscription lapsed (HTTP 402 / sync_suspended)', () => {
  it('the transport turns a 402 into a SuspendedSyncError, whatever the message', async () => {
    const { t } = stubTransport(async () => pgError(402, 'sync_suspended', 'PT402'));
    await expect(t.rpc('sync_push_sale', { p: {} })).rejects.toBeInstanceOf(SuspendedSyncError);
    const odd = stubTransport(async () => pgError(402, 'something else', 'PT402'));
    await expect(odd.t.rpc('sync_push_sale', { p: {} })).rejects.toBeInstanceOf(SuspendedSyncError);
  });

  it('classifies the message even without a status', () => {
    expect(classifySyncError('sync_suspended', { code: 'PT402' })).toBeInstanceOf(SuspendedSyncError);
    expect(classifySyncError('anything', { status: 402 })).toBeInstanceOf(SuspendedSyncError);
    // Message text alone proves nothing: no code and no status means a plain transient error.
    expect(classifySyncError('sync_suspended')).not.toBeInstanceOf(SuspendedSyncError);
    expect(classifySyncError('failed to parse: sync_suspended in a log line')).toBeInstanceOf(Error);
  });

  describe('with a queued action', () => {
    let deps: ReturnType<typeof testDeps>;
    let scheduler: SyncScheduler;
    let timers: FakeTimers;
    const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>();
    const transport: SyncTransport = { rpc };

    beforeEach(async () => {
      deps = testDeps();
      const { staffIds } = await seedDemo(deps);
      await openShift(deps, staffIds[0]!, 10000);
      rpc.mockReset();
      rpc.mockRejectedValue(new SuspendedSyncError());
      timers = new FakeTimers(() => scheduler.settled());
      scheduler = new SyncScheduler(deps, transport, { timers });
    });
    afterEach(() => scheduler.stop());

    it('keeps the action queued and records nothing as a problem', async () => {
      expect(await deps.db.outbox.count()).toBe(1);
      const r = await pushOutbox(deps, transport, 'T1');
      expect(r.stoppedBy).toBe('transient');
      expect(await deps.db.outbox.count()).toBe(1);
      expect(await deps.db.syncProblems.count()).toBe(0);
    });

    it('goes to the suspended state, keeps retrying, and sends the queue once the owner has paid', async () => {
      scheduler.start();
      await timers.advance(600);
      expect(scheduler.status.state).toBe('suspended');
      expect(scheduler.status.pending).toBe(1);
      expect(timers.pending().length).toBeGreaterThan(0);

      rpc.mockImplementation(async (name) => {
        if (name === 'sync_push_shift') return { status: 'ok' };
        if (name === 'sync_pull') return { changes: [], cursor: 0, hasMore: false };
        return null;
      });
      scheduler.syncNow();
      await timers.advance(600);
      expect(scheduler.status.state).toBe('idle');
      expect(await deps.db.outbox.count()).toBe(0);
    });

    it('is not safe to install an update while suspended', () => {
      expect(updateReadiness({ pending: 0, problems: 0, state: 'suspended' }).safe).toBe(false);
    });
  });

  it('the badge and the error text say the subscription lapsed', () => {
    expect(syncBadgeText('suspended', 3, 0)).toBe('Subscription lapsed — 3 waiting');
    expect(syncErrorMessage(new SuspendedSyncError())).toBe(SUSPENDED_TEXT);
    expect(SUSPENDED_TEXT).toMatch(/sales are kept on this tablet/);
  });

  it('shows a non-blocking banner only while suspended', () => {
    const deps = testDeps();
    const mk = (state: 'suspended' | 'idle') => {
      const scheduler = new SyncScheduler(deps, { rpc: async () => null });
      scheduler.status = { state, pending: 2, problems: 0, lastSyncAt: null };
      return { ...NO_SYNC, scheduler };
    };
    const view = (state: 'suspended' | 'idle') => (
      <DepsProvider deps={deps}>
        <SyncProvider initial={mk(state)} makeClient={() => ({}) as never}>
          <SuspendedBanner />
          <button type="button">Charge</button>
        </SyncProvider>
      </DepsProvider>
    );
    const { unmount } = render(view('idle'));
    expect(screen.queryByTestId('suspended-banner')).toBeNull();
    unmount();
    render(view('suspended'));
    expect(screen.getByTestId('suspended-banner')).toHaveTextContent(SUSPENDED_TEXT);
    expect(screen.getByRole('button', { name: 'Charge' })).toBeEnabled();
  });
});
