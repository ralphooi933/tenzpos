import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { fullResync } from '../../../src/counter/sync/pull';
import { addUser, sharedServer } from '../../server/harness';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import { AuthSyncError, TransientSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { testDeps } from '../helpers';
import { jsonResponse, stubTransport } from './stubClient';
import { FakeTimers } from './fakeTimers';

const EMPTY_PAGE = { changes: [], cursor: 0, hasMore: false };

/** A transport whose sync_pull does what `pull` says; pushes never happen (the outbox is empty). */
function fakeTransport(pull: () => Promise<unknown>) {
  // sync_report is the scheduler's own housekeeping call after a good run: it is neither counted
  // nor given the pull's behaviour, so these tests keep counting the sync work only.
  const t = { calls: 0, rpc: vi.fn(async (name: string, _args?: Record<string, unknown>) => {
    if (name === 'sync_report') return null;
    t.calls++;
    return pull();
  }) };
  return t satisfies SyncTransport;
}

let deps: ReturnType<typeof testDeps>;
let scheduler: SyncScheduler;
let timers: FakeTimers;

function make(transport: SyncTransport) {
  timers = new FakeTimers(() => scheduler.settled());
  scheduler = new SyncScheduler(deps, transport, { timers });
  return scheduler;
}

beforeEach(async () => {
  deps = testDeps();
  await seedDemo(deps);
});

afterEach(() => {
  scheduler?.stop();
  vi.restoreAllMocks();
});

describe('SyncScheduler', () => {
  it('two kicks within 500 ms run once', async () => {
    const t = fakeTransport(async () => EMPTY_PAGE);
    const s = make(t);
    s.start(); // kicks
    await timers.advance(200);
    s.kick();
    await timers.advance(499);
    expect(t.calls).toBe(0);
    await timers.advance(1);
    expect(t.calls).toBe(1);
    expect(s.status.state).toBe('idle');
    expect(s.status.lastSyncAt).toBe(deps.now().toISOString());
    expect(timers.pending()).toEqual([60_000]);
  });

  it('a kick during a run schedules exactly one more run', async () => {
    let release!: () => void;
    const t = fakeTransport(() => (t.calls === 1 ? new Promise((r) => (release = () => r(EMPTY_PAGE))) : Promise.resolve(EMPTY_PAGE)));
    const s = make(t);
    s.start();
    timers.advance(500).catch(() => {}); // fires the run, which blocks in sync_pull
    await vi.waitFor(() => expect(t.calls).toBe(1));
    expect(s.status.state).toBe('syncing');
    s.kick();
    s.kick();
    release();
    await s.settled();
    await timers.advance(500);
    expect(t.calls).toBe(2);
    await timers.advance(500);
    expect(t.calls).toBe(2);
  });

  it('backs off 5 s then 10 s after transient failures, and success resets the delay', async () => {
    let fail = true;
    const t = fakeTransport(async () => {
      if (fail) throw new TransientSyncError('503 Service Unavailable');
      return EMPTY_PAGE;
    });
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('error');
    expect(timers.pending()).toEqual([5_000]);
    s.kick(); // ignored while backing off
    expect(timers.pending()).toEqual([5_000]);
    await timers.advance(5_000);
    expect(t.calls).toBe(2);
    expect(timers.pending()).toEqual([10_000]);
    fail = false;
    await timers.advance(10_000);
    expect(t.calls).toBe(3);
    expect(s.status.state).toBe('idle');
    expect(timers.pending()).toEqual([60_000]);
    fail = true;
    await timers.advance(60_000);
    expect(timers.pending()).toEqual([5_000]);
  });

  it('caps the backoff at maxDelayMs', async () => {
    const t = fakeTransport(async () => {
      throw new TransientSyncError('timeout');
    });
    timers = new FakeTimers(() => scheduler.settled());
    scheduler = new SyncScheduler(deps, t, { timers, baseDelayMs: 100, maxDelayMs: 250 });
    scheduler.start();
    await timers.advance(500);
    await timers.advance(100);
    await timers.advance(200);
    expect(timers.pending()).toEqual([250]);
  });

  it('an auth failure sets signin and stops retries until resume', async () => {
    let auth = true;
    const t = fakeTransport(async () => {
      if (auth) throw new AuthSyncError('revoked');
      return EMPTY_PAGE;
    });
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('signin');
    expect(timers.pending()).toEqual([]);
    s.kick();
    window.dispatchEvent(new Event('online'));
    await timers.advance(600_000);
    expect(t.calls).toBe(1);
    auth = false;
    s.resume();
    await timers.advance(500);
    expect(t.calls).toBe(2);
    expect(s.status.state).toBe('idle');
  });

  it('an unexpected rejection is state error with backoff, never unhandled', async () => {
    const t = fakeTransport(async () => null); // a malformed page makes pullChanges throw
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('error');
    expect(timers.pending()).toEqual([5_000]);
  });

  it('a fetch TypeError is offline and a 503 is error (supabase transport)', async () => {
    const down = stubTransport(async () => {
      throw new TypeError('Failed to fetch');
    });
    const s = make(down.t);
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('offline');
    s.stop();

    const busy = stubTransport(async () => new Response('Service Unavailable', { status: 503 }));
    const s2 = make(busy.t);
    s2.start();
    await timers.advance(500);
    expect(s2.status.state).toBe('error');
    expect(busy.calls.some((u) => u.endsWith('/rpc/sync_pull'))).toBe(true);
  });

  it('navigator offline at run start is offline with no RPC; an online event kicks a run', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const t = stubTransport(async () => jsonResponse(EMPTY_PAGE));
    const s = make(t.t);
    const states: string[] = [];
    s.subscribe((st) => states.push(st.state));
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('offline');
    expect(t.calls).toEqual([]);

    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    expect(timers.pending()).toEqual([500]); // backoff dropped, run kicked
    await timers.advance(500);
    expect(s.status.state).toBe('idle');
    expect(t.calls.filter((u) => u.endsWith('/rpc/sync_pull'))).toHaveLength(1);
    expect(states).toContain('syncing');
  });

  it('a window offline event shows offline', async () => {
    const s = make(fakeTransport(async () => EMPTY_PAGE));
    s.start();
    await timers.advance(500);
    window.dispatchEvent(new Event('offline'));
    expect(s.status.state).toBe('offline');
  });

  it('reports pending and problem counts after a run', async () => {
    const s = make(fakeTransport(async () => EMPTY_PAGE));
    await deps.db.syncProblems.add({ row: { actionId: 'a', kind: 'cash', recordId: 'x', payload: null as never, createdAt: '' }, error: 'rejected: x', at: '' });
    s.start();
    await timers.advance(500);
    expect(s.status).toMatchObject({ pending: 0, problems: 1 });
  });

  it('exclusive waits for the current run, holds kicks and timers, then resumes', async () => {
    let release!: () => void;
    const t = fakeTransport(() =>
      t.calls === 1 ? new Promise((r) => (release = () => r(EMPTY_PAGE))) : Promise.resolve(EMPTY_PAGE),
    );
    const s = make(t);
    s.start();
    timers.advance(500).catch(() => {});
    await vi.waitFor(() => expect(t.calls).toBe(1));
    let ranAfterRun = false;
    const done = s.exclusive(async () => {
      ranAfterRun = s.status.state === 'idle'; // the in-flight run finished first
      expect(s.paused).toBe(true);
      s.kick();
      s.syncNow();
      await timers.advance(120_000);
      expect(t.calls).toBe(1);
      return 'ok';
    });
    release();
    expect(await done).toBe('ok');
    expect(ranAfterRun).toBe(true);
    expect(s.paused).toBe(false);
    expect(timers.pending()).toEqual([500]);
    await timers.advance(500);
    expect(t.calls).toBe(2);
  });

  it('a run stopped mid-pull applies nothing more and does not restart', async () => {
    let release!: () => void;
    const page = {
      changes: [{ seq: 1, table: 'categories', id: 'late', op: 'upsert', row: { id: 'late', name: 'Late', sort_order: 0, active: true } }],
      cursor: 1,
      hasMore: false,
    };
    const t = fakeTransport(() => new Promise((r) => (release = () => r(page))));
    const s = make(t);
    s.start();
    timers.advance(500).catch(() => {});
    await vi.waitFor(() => expect(t.calls).toBe(1));
    s.stop();
    release();
    await s.settled();
    expect(await deps.db.categories.get('late')).toBeUndefined();
    expect((await deps.db.meta.get('pullCursor'))?.value ?? 0).toBe(0);
    expect(t.calls).toBe(1);
    expect(s.status.state).toBe('syncing'); // no error shown for a stop
    expect(timers.pending()).toEqual([]);
  });

  it('exclusive releases its hold when fn rejects', async () => {
    const s = make(fakeTransport(async () => EMPTY_PAGE));
    s.start();
    await timers.advance(500);
    await expect(s.exclusive(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(s.paused).toBe(false);
  });
});

describe('SyncScheduler sync_report', () => {
  const reportCalls = (t: { rpc: { mock: { calls: unknown[][] } } }) =>
    t.rpc.mock.calls.filter((c) => c[0] === 'sync_report');

  it('reports the outbox and problem counts after a successful run', async () => {
    const t = fakeTransport(async () => {
      // An action made while the pull was in flight is still waiting afterwards.
      await deps.db.outbox.add({ actionId: 'late', kind: 'cash', recordId: 'x', payload: null as never, createdAt: '' });
      return EMPTY_PAGE;
    });
    await deps.db.syncProblems.add({ row: { actionId: 'a', kind: 'cash', recordId: 'x', payload: null as never, createdAt: '' }, error: 'rejected: x', at: '' });
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(reportCalls(t)).toEqual([['sync_report', { p: { pending: 1, problems: 1 } }]]);
    expect(s.status.state).toBe('idle');
  });

  it('does not report after a failed run', async () => {
    const t = fakeTransport(async () => {
      throw new TransientSyncError('503');
    });
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('error');
    expect(reportCalls(t)).toEqual([]);
  });

  it('a failing report leaves the state idle and the sync time set', async () => {
    const t = fakeTransport(async () => EMPTY_PAGE);
    t.rpc.mockImplementation(async (name: string) => {
      if (name === 'sync_report') throw new TransientSyncError('503');
      return EMPTY_PAGE;
    });
    const s = make(t);
    s.start();
    await timers.advance(500);
    expect(reportCalls(t)).toHaveLength(1);
    expect(s.status.state).toBe('idle');
    expect(s.status.lastSyncAt).toBe(deps.now().toISOString());
    expect(timers.pending()).toEqual([60_000]);
  });

  it('a rejected or auth-failing report is swallowed as well', async () => {
    for (const err of [new AuthSyncError('revoked'), new Error('boom')]) {
      const t = fakeTransport(async () => EMPTY_PAGE);
      t.rpc.mockImplementation(async (name: string) => {
        if (name === 'sync_report') throw err;
        return EMPTY_PAGE;
      });
      const s = make(t);
      s.start();
      await timers.advance(500);
      expect(s.status.state).toBe('idle');
      s.stop();
    }
  });
});

describe('SyncScheduler sync_report (PGlite)', () => {
  const pg = sharedServer();
  it('reaches device_status over the real transport, once per good run', { timeout: 60_000 }, async () => {
    deps = { ...testDeps(), newId: () => randomUUID() } as typeof deps;
    await seedDemo(deps);
    const server = pg();
    const device = await addUser(server, 'device', 'T1');
    await seedServerFromDexie(server, deps.db);
    await deps.db.syncProblems.add({ row: { actionId: 'a', kind: 'cash', recordId: 'x', payload: null as never, createdAt: '' }, error: 'rejected: x', at: '' });
    const s = make(pgliteTransport(server, device));
    s.start();
    await timers.advance(500);
    expect(s.status.state).toBe('idle');
    const r = await server.query(`select device_id, pending_actions, problems from device_status`);
    expect(r.rows).toEqual([{ device_id: 'T1', pending_actions: 0, problems: 1 }]);
    await timers.advance(60_000);
    expect((await server.query(`select 1 from device_status`)).rows).toHaveLength(1);
  });
});

describe('SyncScheduler with a resync (PGlite)', () => {
  const pg = sharedServer();
  it('a sale made while a resync is fetching makes the resync refuse; the old catalog stays and the sale pushes', { timeout: 60_000 }, async () => {
    deps = { ...testDeps(), newId: () => randomUUID() } as typeof deps;
    const aina = (await seedDemo(deps)).staffIds[0]!;
    await deps.db.vouchers.update('v-rm5off', { maxUses: 5 });
    const server = pg();
    const device = await addUser(server, 'device', 'T1');
    await seedServerFromDexie(server, deps.db);
    await openShift(deps, aina, 0);
    // Enough rows for a two-page resync; the voucher comes on page 1.
    await server.exec(`insert into categories (id, name) select 'cat' || g, 'x' from generate_series(1, 600) g`);
    const inner = pgliteTransport(server, device);
    let resyncPulls: number | null = null;
    let releasePull: (() => void) | null = null;
    const t: SyncTransport = {
      async rpc(name, args) {
        const r = await inner.rpc(name, args);
        if (name === 'sync_pull' && resyncPulls !== null) {
          resyncPulls++;
          // The owner edits the voucher after page 1 was fetched, so page 2 carries it again
          // (used_count 0); page 2 is then held, stale, while a sale could be pushed.
          if (resyncPulls === 1) await server.query(`update vouchers set min_spend_sen = 0 where id = 'v-rm5off'`);
          if (resyncPulls === 2) await new Promise<void>((res) => (releasePull = res));
        }
        return r;
      },
    };
    const s = make(t);
    s.start();
    await timers.advance(500); // pushes the shift, pulls
    expect(s.status.state).toBe('idle');

    resyncPulls = 0;
    const resync = s.exclusive(() => fullResync(deps, t));
    await vi.waitFor(() => expect(releasePull).not.toBeNull(), { timeout: 15_000 });
    // The staged resync has applied nothing yet: the old catalog is still there to sell from.
    const catalogBefore = await deps.db.categories.count();
    await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: {
        lines: [{ lineId: 'l1', variantId: 'cake6', qty: 1, manualDiscount: null }],
        cartManualDiscount: null,
        voucherCode: 'RM5OFF',
        paymentMethod: 'card',
      },
      tenderedSen: null,
    });
    s.kick();
    await timers.advance(5_000); // nothing is pushed while the resync holds the scheduler
    releasePull!();
    // The sale is queued, so replacing the catalog now would race it: the resync refuses, whole.
    await expect(resync).rejects.toThrow('Sync pending changes first');
    resyncPulls = null;
    expect(await deps.db.categories.count()).toBe(catalogBefore);
    const during = await loadPricingContext(deps);
    expect(during.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(1);

    await timers.advance(500); // now the sale is pushed and the count pulled
    expect(await deps.db.outbox.count()).toBe(0);
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(1);
    const ctx = await loadPricingContext(deps);
    expect(ctx.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(1);
  });
});
