import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushOutbox } from '../../../src/counter/sync/push';
import { pullChanges } from '../../../src/counter/sync/pull';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { resyncAfterUpdate } from '../../../src/counter/sync/versionSkew';
import { testDeps } from '../helpers';
import { FakeTimers } from './fakeTimers';

vi.mock('../../../src/counter/sync/push', () => ({ pushOutbox: vi.fn() }));
vi.mock('../../../src/counter/sync/pull', () => ({ pullChanges: vi.fn(async () => undefined) }));
vi.mock('../../../src/counter/sync/versionSkew', () => ({ resyncAfterUpdate: vi.fn(async () => 'current') }));

const transport: SyncTransport = { rpc: vi.fn(async () => null) };
let scheduler: SyncScheduler;
let timers: FakeTimers;
let deps: ReturnType<typeof testDeps>;

function make(opts: { appVersion?: string } = {}) {
  timers = new FakeTimers(() => scheduler.settled());
  scheduler = new SyncScheduler(deps, transport, { timers, ...opts });
  return scheduler;
}

beforeEach(() => {
  deps = testDeps();
  vi.mocked(pushOutbox).mockReset();
  vi.mocked(pushOutbox).mockResolvedValue({ stoppedBy: null } as never);
  vi.mocked(pullChanges).mockClear();
  vi.mocked(resyncAfterUpdate).mockReset();
  vi.mocked(resyncAfterUpdate).mockResolvedValue('current');
});
afterEach(() => scheduler?.stop());

describe('scheduler and the post-update resync', () => {
  it('calls resyncAfterUpdate with the app version after a good push and pull', async () => {
    make({ appVersion: '1.2.0' });
    scheduler.start();
    await timers.advance(500);
    expect(resyncAfterUpdate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resyncAfterUpdate).mock.calls[0]?.[2]).toBe('1.2.0');
    expect(scheduler.status.state).toBe('idle');
  });

  it('does not call it when no app version was given', async () => {
    make();
    scheduler.start();
    await timers.advance(500);
    expect(pullChanges).toHaveBeenCalled();
    expect(resyncAfterUpdate).not.toHaveBeenCalled();
  });

  it('does not call it when the push stopped on a transient failure', async () => {
    vi.mocked(pushOutbox).mockResolvedValue({ stoppedBy: 'transient' } as never);
    make({ appVersion: '1.2.0' });
    scheduler.start();
    await timers.advance(500);
    expect(resyncAfterUpdate).not.toHaveBeenCalled();
  });

  it('a failing resync marks the run as an error and is not retried inside the same run', async () => {
    vi.mocked(resyncAfterUpdate).mockRejectedValue(new Error('boom'));
    make({ appVersion: '1.2.0' });
    scheduler.start();
    await timers.advance(500);
    expect(resyncAfterUpdate).toHaveBeenCalledTimes(1);
    expect(scheduler.status.state).toBe('error');
  });
});
