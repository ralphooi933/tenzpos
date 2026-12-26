import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { PinError } from '../../../src/counter/services/errors';
import { addCashMovement, openShift } from '../../../src/counter/services/shift';
import { dismissProblem, retryProblems } from '../../../src/counter/sync/problems';
import { pushOutbox } from '../../../src/counter/sync/push';
import { RejectedSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

/* Fix wave item 11: the owner re-queues or dismisses rows the server rejected. */

const OWNER_PIN = '111111';
type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let aina: string;

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, aina, 10000);
  expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, stoppedBy: 'done' });
});

/** A transport that rejects every cash push once (as a server bug would), and is normal otherwise. */
function rejectingCash(): SyncTransport {
  const inner = pgliteTransport(server, device);
  return {
    rpc: async (name, args) => {
      if (name === 'sync_push_cash') throw new RejectedSyncError('bad payload');
      return inner.rpc(name, args);
    },
  };
}

async function twoProblems() {
  await addCashMovement(deps, aina, 'cash_in', 500, 'float', 'c1');
  await addCashMovement(deps, aina, 'cash_out', 200, 'milk', 'c2');
  const queued = await deps.db.outbox.orderBy('seq').toArray();
  expect(await pushOutbox(deps, rejectingCash(), 'T1')).toEqual({ pushed: 0, problems: 2, stoppedBy: 'done' });
  return queued;
}

describe('retryProblems', () => {
  it('re-queues every problem with its original actionId and payload, then they push', async () => {
    const queued = await twoProblems();
    expect(await retryProblems(deps, OWNER_PIN)).toEqual({ requeued: 2 });
    expect(await deps.db.syncProblems.count()).toBe(0);
    const again = await deps.db.outbox.orderBy('seq').toArray();
    expect(again.map((r) => [r.actionId, r.kind, r.recordId, r.payload])).toEqual(
      queued.map((r) => [r.actionId, r.kind, r.recordId, r.payload]),
    );
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 2, problems: 0, stoppedBy: 'done' });
    const ids = (await server.query<{ action_id: string }>(`select action_id::text from sync_actions where kind = 'cash' order by created_at`)).rows;
    expect(ids.map((r) => r.action_id).sort()).toEqual(queued.map((r) => r.actionId).sort());
  });

  it('needs the owner PIN and changes nothing without it', async () => {
    await twoProblems();
    await expect(retryProblems(deps, '222222')).rejects.toBeInstanceOf(PinError);
    expect(await deps.db.syncProblems.count()).toBe(2);
    expect(await deps.db.outbox.count()).toBe(0);
  });

  it('does not queue an action twice', async () => {
    const [first] = await twoProblems();
    await deps.db.outbox.add({ ...first!, seq: undefined });
    expect(await retryProblems(deps, OWNER_PIN)).toEqual({ requeued: 1 });
    expect(await deps.db.outbox.count()).toBe(2);
    expect(await deps.db.syncProblems.count()).toBe(0);
  });
});

describe('dismissProblem', () => {
  it('removes just that problem, with the owner PIN', async () => {
    await twoProblems();
    const [a, b] = await deps.db.syncProblems.orderBy('id').toArray();
    await expect(dismissProblem(deps, '222222', a!.id!)).rejects.toBeInstanceOf(PinError);
    await dismissProblem(deps, OWNER_PIN, a!.id!);
    expect((await deps.db.syncProblems.toArray()).map((p) => p.id)).toEqual([b!.id]);
    expect(await deps.db.outbox.count()).toBe(0);
    // The local record itself stays.
    expect(await deps.db.cashMovements.count()).toBe(2);
  });
});
