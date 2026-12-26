import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { UpdateReadiness } from '../../../src/counter/ui/components/UpdateReadiness';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider, type SyncRuntime } from '../../../src/counter/ui/SyncContext';
import type { SyncScheduler, SyncState } from '../../../src/counter/sync/scheduler';
import { testDeps } from '../helpers';

afterEach(cleanup);

const outboxRow = (n: number) =>
  ({ kind: 'stock', actionId: `act-${n}`, payload: { kind: 'stock', movements: [] } }) as never;

function schedulerIn(state: SyncState): SyncRuntime {
  const scheduler = {
    status: { state, pending: 0, problems: 0, lastSyncAt: null },
    subscribe: () => () => {},
    start: vi.fn(),
    stop: vi.fn(),
  } as unknown as SyncScheduler;
  return { ...NO_SYNC, scheduler };
}

function mount(deps: ReturnType<typeof testDeps>, runtime: SyncRuntime = NO_SYNC) {
  return render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={runtime} makeClient={() => ({}) as never}>
        <UpdateReadiness />
      </SyncProvider>
    </DepsProvider>,
  );
}

describe('UpdateReadiness', () => {
  it('reads "Safe to update" with nothing queued', async () => {
    mount(testDeps());
    expect(await screen.findByText('Safe to update')).toBeInTheDocument();
  });

  it('reads the unsynced count when records are queued', async () => {
    const deps = testDeps();
    await deps.db.outbox.bulkAdd([1, 2, 3].map(outboxRow));
    mount(deps);
    expect(await screen.findByText('3 records not synced, sync or export a backup first')).toBeInTheDocument();
  });

  it('counts sync problems as unsynced', async () => {
    const deps = testDeps();
    await deps.db.syncProblems.add({ row: outboxRow(1), error: 'rejected', at: '2026-11-26T00:00:00.000Z' });
    mount(deps);
    expect(await screen.findByText('1 record not synced, sync or export a backup first')).toBeInTheDocument();
  });

  it('follows the database live, without waiting for a sync', async () => {
    const deps = testDeps();
    mount(deps);
    expect(await screen.findByText('Safe to update')).toBeInTheDocument();
    await act(async () => {
      await deps.db.outbox.add(outboxRow(1));
    });
    expect(await screen.findByText('1 record not synced, sync or export a backup first')).toBeInTheDocument();
    await act(async () => {
      await deps.db.outbox.clear();
    });
    expect(await screen.findByText('Safe to update')).toBeInTheDocument();
  });

  it('is not safe while a sync is running', async () => {
    mount(testDeps(), schedulerIn('syncing'));
    expect(await screen.findByText('A sync is running, wait for it to finish')).toBeInTheDocument();
    expect(screen.queryByText('Safe to update')).not.toBeInTheDocument();
  });
});
