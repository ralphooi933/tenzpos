import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { testDeps } from '../helpers';
import { FakeTimers } from './fakeTimers';

let scheduler: SyncScheduler;
afterEach(() => scheduler?.stop());

function setup(appVersion?: string) {
  const rpc = vi.fn(async (name: string, _args?: Record<string, unknown>) =>
    name === 'sync_pull' ? { changes: [], cursor: 0, hasMore: false } : null,
  );
  const transport: SyncTransport = { rpc };
  const timers = new FakeTimers(() => scheduler.settled());
  scheduler = new SyncScheduler(testDeps(), transport, { timers, ...(appVersion ? { appVersion } : {}) });
  return { rpc, timers };
}

const reportArgs = (rpc: ReturnType<typeof setup>['rpc']) =>
  rpc.mock.calls.find((c) => c[0] === 'sync_report')?.[1] as { p: Record<string, unknown> };

describe('sync_report', () => {
  it('carries app_version when the scheduler has one', async () => {
    const { rpc, timers } = setup('0.6.0');
    scheduler.start();
    await timers.advance(1000);
    expect(reportArgs(rpc).p).toEqual({ pending: 0, problems: 0, app_version: '0.6.0' });
  });

  it('has no app_version key when none is set', async () => {
    const { rpc, timers } = setup();
    scheduler.start();
    await timers.advance(1000);
    expect(reportArgs(rpc).p).toEqual({ pending: 0, problems: 0 });
  });
});
