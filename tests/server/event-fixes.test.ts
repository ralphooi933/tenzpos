import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { as, DEFAULT_SHOP, sharedServer } from './harness';
import { one, push, seedPushServer, type Json } from './fixtures';

/* Attack 4: the server's side of counting, of ending late and of a tablet that has not heard the shop left Event. */

const server = sharedServer();

async function setup() {
  const db = server();
  return { db, ...(await seedPushServer(db)) };
}

const event = (id: string, started: string): Json => ({
  id, device_id: 'T1', name: 'Fair', starts_on: started.slice(0, 10), ends_on: started.slice(0, 10), float_sen: 0,
  status: 'running', opened_by: 'stf1', closed_by: null, started_at: started, ended_at: null,
});
const start = (id: string, started: string): Json => ({ action_id: randomUUID(), op: 'start', staff_id: 'stf1', event: event(id, started), counts: [] });

const edition = (db: Awaited<ReturnType<typeof setup>>['db'], owner: string, value: string) =>
  as(db, owner, (tx) => tx.query(`update settings set edition = $1 where id = 'settings'`, [value]));

describe('a shop that left Event', () => {
  it('refuses a start made after it left, takes one made before, and takes all again once back', async () => {
    const { db, owner, t1 } = await setup();
    await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
    await edition(db, owner, 'event');
    await edition(db, owner, 'full');
    const later = new Date(Date.now() + 60_000).toISOString();
    await expect(push(db, t1, 'sync_push_event', start('ev1', later))).rejects.toThrow('rejected: this shop is not using Event');
    await expect(push(db, owner, 'bo_event', { op: 'start', id: 'ev2', name: 'Fair', starts_on: later.slice(0, 10), ends_on: later.slice(0, 10), float_sen: 0 })).rejects.toThrow('not using Event');
    // Offline at the fair, arriving late: the event happened, so it is kept.
    await push(db, t1, 'sync_push_event', start('ev3', '2026-11-21T01:00:00.000Z'));
    await edition(db, owner, 'event');
    await push(db, t1, 'sync_push_event', start('ev4', later));
  });
});

describe('ending an event long after it was over', () => {
  const ended = async (db: Awaited<ReturnType<typeof setup>>['db'], owner: string, over: Json = {}) => {
    await push(db, owner, 'bo_event', { op: 'end', id: 'ev1', ...over });
    return one<{ d: string }>(db, `select ends_on::text as d from events where id = 'ev1'`).then((r) => r.d);
  };
  const begun = async () => {
    const s = await setup();
    await push(s.db, s.t1, 'sync_push_event', start('ev1', '2026-11-21T01:00:00.000Z'));
    return s;
  };

  it('keeps the planned last day unless another is named', async () => {
    const { db, owner } = await begun();
    expect(await ended(db, owner)).toBe('2026-11-21');
  });

  it('takes the last day named, within the event', async () => {
    const { db, owner } = await begun();
    await expect(ended(db, owner, { last_day: '2026-11-20' })).rejects.toThrow('bad event dates');
    await expect(ended(db, owner, { last_day: '2099-01-01' })).rejects.toThrow('bad event dates');
    expect(await ended(db, owner, { last_day: '2026-11-23' })).toBe('2026-11-23');
  });
});

describe('a permission in another shop', () => {
  it('does not allow writing this shop\'s payment QR', async () => {
    const { db, t1 } = await setup();
    const ok = await as(db, t1, (tx) => tx.query<{ ok: boolean }>(`select app.photo_qr_allowed($1, 'insert') as ok`, [`${DEFAULT_SHOP}/payment-qr-x.png`]));
    expect(ok.rows[0]!.ok).toBe(false);
  });
});
