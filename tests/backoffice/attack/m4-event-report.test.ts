import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { testBoDeps } from '../helpers';
import { loadEventReport } from '../../../src/backoffice/services/eventReport';
import { listEvents, startEvent } from '../../../src/backoffice/services/events';
import { as, sharedServer } from '../../server/harness';
import { push, resetReceipts, saleAction, seedPushServer, shift } from '../../server/fixtures';

/* Attack: the event report across midnight, with a late end, and with trading that is not the event's. */

const shared = sharedServer();
let db: PGlite;
let owner: string;
let t1: string;

beforeEach(async () => {
  resetReceipts();
  db = shared();
  ({ owner, t1 } = await seedPushServer(db));
  await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
});
const deps = () => testBoDeps(db, { userId: owner });
const myt = (day: string, time: string) => new Date(`2026-11-${day}T${time}:00+08:00`).toISOString();
const sh = (id: string, over: object) => push(db, t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift(id, over as never) });

describe('a night market that closes after midnight', () => {
  it('EV-11 one day of the event shows the cash of the same sales', async () => {
    await startEvent(deps(), { name: 'Night market', startsOn: '2026-11-21', endsOn: '2026-11-22', floatSen: 10000 });
    await sh('n1', { opened_at: myt('21', '18:00') });
    await push(db, t1, 'sync_push_sale', saleAction('late', { shift_id: 'n1', created_at: myt('22', '00:30') }));
    await sh('n1', { opened_at: myt('21', '18:00'), closed_at: myt('22', '01:00'), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 });
    const e = (await listEvents(deps()))[0]!;
    for (const day of ['2026-11-21', '2026-11-22']) {
      const r = await loadEventReport(deps(), e, '2026-11-25', day);
      const drawer = r.cash.reduce((a, c) => a + (c.expectedSen ?? 0) - c.floatSen, 0);
      expect({ day, drawer }).toEqual({ day, drawer: r.takenSen });
    }
  });
});

describe('an event somebody forgot to end', () => {
  it('EV-12 does not take the next week of shop sales into its report', async () => {
    await startEvent(deps(), { name: 'Bazaar', startsOn: '2026-11-21', endsOn: '2026-11-21', floatSen: 0 });
    await sh('a', { opened_at: myt('21', '10:00') });
    await push(db, t1, 'sync_push_sale', saleAction('at-event', { shift_id: 'a', created_at: myt('21', '12:00') }));
    await push(db, t1, 'sync_push_sale', saleAction('at-shop', { shift_id: 'a', created_at: myt('24', '12:00') }));
    const e = (await listEvents(deps()))[0]!;
    await as(db, owner, (tx) => tx.query(`select bo_event($1::jsonb)`, [JSON.stringify({ op: 'end', id: e.id })]));
    const ended = (await listEvents(deps()))[0]!;
    expect((await loadEventReport(deps(), ended, '2026-11-25')).bills).toBe(1);
  });
});
