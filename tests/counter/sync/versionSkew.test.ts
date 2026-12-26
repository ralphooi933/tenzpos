import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fullResync } from '../../../src/counter/sync/pull';
import { resyncAfterUpdate } from '../../../src/counter/sync/versionSkew';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { testDeps } from '../helpers';

vi.mock('../../../src/counter/sync/pull', () => ({ fullResync: vi.fn(async () => undefined) }));

const transport: SyncTransport = { rpc: vi.fn(async () => null) };
let deps: ReturnType<typeof testDeps>;
const stored = async () => (await deps.db.meta.get('syncedAppVersion'))?.value;

beforeEach(() => {
  deps = testDeps();
  vi.mocked(fullResync).mockReset();
  vi.mocked(fullResync).mockResolvedValue(undefined);
});

describe('resyncAfterUpdate', () => {
  it('first sync after install records the version and does not resync', async () => {
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('recorded');
    expect(await stored()).toBe('0.6.0');
    expect(fullResync).not.toHaveBeenCalled();
  });

  it('same version is a no-op', async () => {
    await deps.db.meta.put({ key: 'syncedAppVersion', value: '0.6.0' });
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('current');
    expect(fullResync).not.toHaveBeenCalled();
  });

  it('a new version with rows in the outbox is deferred and the stored version is unchanged', async () => {
    await deps.db.meta.put({ key: 'syncedAppVersion', value: '0.5.0' });
    await deps.db.outbox.add({ kind: 'stock', payload: { kind: 'stock', movements: [] } } as never);
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('deferred');
    expect(await stored()).toBe('0.5.0');
    expect(fullResync).not.toHaveBeenCalled();
  });

  it('a new version with a sync problem row is deferred too', async () => {
    await deps.db.meta.put({ key: 'syncedAppVersion', value: '0.5.0' });
    await deps.db.syncProblems.add({ row: { kind: 'stock' } as never, error: 'rejected', at: '2026-11-26T00:00:00.000Z' });
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('deferred');
    expect(await stored()).toBe('0.5.0');
    expect(fullResync).not.toHaveBeenCalled();
  });

  it('a new version with an empty outbox runs one full resync, then records the version', async () => {
    await deps.db.meta.put({ key: 'syncedAppVersion', value: '0.5.0' });
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('resynced');
    expect(fullResync).toHaveBeenCalledTimes(1);
    expect(await stored()).toBe('0.6.0');
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('current');
    expect(fullResync).toHaveBeenCalledTimes(1);
  });

  it('a failed resync throws, keeps the old stored version, and is retried next run (no loop inside one call)', async () => {
    await deps.db.meta.put({ key: 'syncedAppVersion', value: '0.5.0' });
    vi.mocked(fullResync).mockRejectedValueOnce(new Error('boom'));
    await expect(resyncAfterUpdate(deps, transport, '0.6.0')).rejects.toThrow('boom');
    expect(fullResync).toHaveBeenCalledTimes(1);
    expect(await stored()).toBe('0.5.0');
    expect(await resyncAfterUpdate(deps, transport, '0.6.0')).toBe('resynced');
    expect(fullResync).toHaveBeenCalledTimes(2);
    expect(await stored()).toBe('0.6.0');
  });
});
