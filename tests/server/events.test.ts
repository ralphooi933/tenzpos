import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { count, one, push, seedPushServer, type Json } from './fixtures';

const server = sharedServer();

const lapse = (db: PGlite) =>
  db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);

const event = (id = 'ev1', over: Json = {}): Json => ({
  id,
  device_id: 'T1',
  name: 'Night market',
  starts_on: '2026-11-21',
  ends_on: '2026-11-23',
  float_sen: 10000,
  status: 'running',
  opened_by: 'stf1',
  closed_by: null,
  started_at: '2026-11-21T01:00:00.000Z',
  ended_at: null,
  ...over,
});

const step = (op: string, e: Json = event(), counts: Json[] = [], over: Json = {}): Json => ({
  action_id: randomUUID(),
  op,
  staff_id: 'stf1',
  event: e,
  counts,
  ...over,
});

const send = (db: PGlite, user: string, p: Json) => push(db, user, 'sync_push_event', p);
const bo = (db: PGlite, user: string, p: Json) => push(db, user, 'bo_event', p);
const items = (db: PGlite, id: string) =>
  db.query(`select variant_id, price_sen, brought from event_items where event_id = $1 order by variant_id`, [id]).then((r) => r.rows);

async function setup() {
  const db = server();
  return { db, ...(await seedPushServer(db)) };
}

describe('sync_push_event: the tablet lifecycle', () => {
  it('starts, counts and ends an event, and a retry changes nothing', async () => {
    const { db, t1 } = await setup();
    const start = step('start');
    await send(db, t1, start);
    await send(db, t1, start);
    expect(await count(db, `select 1 from events`)).toBe(1);
    await send(db, t1, step('count', event(), [{ device_id: 'T1', variant_id: 'v1', brought: 200 }]));
    await send(db, t1, step('count', event(), [{ device_id: 'T1', variant_id: 'v1', brought: 180 }]));
    expect(await items(db, 'ev1')).toEqual([{ variant_id: 'v1', price_sen: 450, brought: 180 }]);
    const end = step('end', event('ev1', { status: 'ended', closed_by: 'stf1', ended_at: '2026-11-22T10:00:00.000Z', ends_on: '2026-11-22' }));
    await send(db, t1, end);
    await send(db, t1, end);
    const row = await one<{ status: string; ends_on: string }>(db, `select status, ends_on::text as ends_on from events`);
    expect(row).toEqual({ status: 'ended', ends_on: '2026-11-22' });
    // The menu is kept with the event (the clearance line is not part of it), and the counts stay.
    expect(await items(db, 'ev1')).toEqual([{ variant_id: 'v1', price_sen: 450, brought: 180 }]);
    expect(await count(db, `select 1 from audit_log where action in ('event.start', 'event.end')`)).toBe(2);
  });

  it('refuses a second running event from another tablet, and ends this tablet\'s forgotten one', async () => {
    const { db, t1, t2 } = await setup();
    await send(db, t1, step('start'));
    await expect(send(db, t2, step('start', event('ev2', { device_id: 'T2' })))).rejects.toThrow('rejected: an event is already running');
    await send(db, t1, step('start', event('ev3', { started_at: '2026-11-22T01:00:00.000Z' })));
    const rows = (await db.query(`select id, status from events order by id`)).rows;
    expect(rows).toEqual([{ id: 'ev1', status: 'ended' }, { id: 'ev3', status: 'running' }]);
  });

  it('needs permission, a bound tablet of its own id and good values', async () => {
    const { db, owner, t1 } = await setup();
    await db.query(`insert into staff (id, name, role, pin) values ('plain', 'Plain', 'staff', '{}')`);
    await db.query(`update staff set role_id = (select id from shop_roles where preset = 'cashier') where id = 'plain'`);
    await expect(send(db, t1, step('start', event(), [], { staff_id: 'plain' }))).rejects.toThrow('rejected: no permission (stock_in)');
    await expect(send(db, t1, step('start', event('ev1', { device_id: 'T2' })))).rejects.toThrow('device');
    await expect(send(db, owner, step('start'))).rejects.toThrow();
    await expect(send(db, t1, step('start', event('ev1', { name: '<b>' })))).rejects.toThrow('rejected: bad event name');
    await expect(send(db, t1, step('start', event('ev1', { ends_on: '2026-11-01' })))).rejects.toThrow('rejected: bad event dates');
    await expect(send(db, t1, step('start', event('ev1', { float_sen: -1 })))).rejects.toThrow('rejected: bad amount');
    await send(db, t1, step('start'));
    await expect(send(db, t1, step('count', event(), [{ device_id: 'T1', variant_id: 'nope', brought: 1 }]))).rejects.toThrow('rejected: unknown variant');
    await expect(send(db, t1, step('count', event(), [{ device_id: 'T1', variant_id: 'v1', brought: -1 }]))).rejects.toThrow('rejected: bad quantity');
  });

  it('refuses a lapsed shop', async () => {
    const { db, owner, t1 } = await setup();
    await lapse(db);
    await expect(send(db, t1, step('start'))).rejects.toThrow(/sync_suspended|shop_read_only/);
    await expect(bo(db, owner, { op: 'start', id: 'ev1', name: 'A', starts_on: '2026-11-21', ends_on: '2026-11-21', float_sen: 0 })).rejects.toThrow('shop_read_only');
    expect(await count(db, `select 1 from events`)).toBe(0);
  });
});

describe('bo_event and the menu copy', () => {
  const start = (id: string, over: Json = {}): Json => ({ op: 'start', id, name: 'Fair', starts_on: '2026-11-21', ends_on: '2026-11-22', float_sen: 5000, ...over });

  it('starts, edits and ends from the back office', async () => {
    const { db, owner, t1 } = await setup();
    await bo(db, owner, start('ev1'));
    await bo(db, owner, start('ev1'));
    await bo(db, owner, { ...start('ev1'), op: 'save', name: 'Big fair', float_sen: 7000 });
    expect(await one(db, `select name, float_sen, status from events`)).toEqual({ name: 'Big fair', float_sen: 7000, status: 'running' });
    await expect(bo(db, owner, start('ev2'))).rejects.toThrow('rejected: an event is already running');
    const ended = await bo(db, owner, { op: 'end', id: 'ev1' });
    expect(ended.status).toBe('ended');
    expect(ended.shop_id).toBeUndefined();
    await expect(bo(db, t1, start('ev3'))).rejects.toThrow();
  });

  it('copies the last menu: prices, active items and the counts as stock received', async () => {
    const { db, owner, t1 } = await setup();
    await send(db, t1, step('start'));
    await send(db, t1, step('count', event(), [{ device_id: 'T1', variant_id: 'v1', brought: 50 }]));
    await send(db, t1, step('end', event('ev1', { status: 'ended', ended_at: '2026-11-21T10:00:00.000Z', ends_on: '2026-11-21' })));
    await db.query(`update variants set price_sen = 999, active = false where id = 'v1'`);
    await bo(db, owner, start('ev2', { copy_from: 'ev1' }));
    expect(await one(db, `select price_sen, active from variants where id = 'v1'`)).toEqual({ price_sen: 450, active: true });
    expect(await items(db, 'ev2')).toEqual([{ variant_id: 'v1', price_sen: 450, brought: 50 }]);
    expect(await one(db, `select type, qty, reason from stock_movements where id = 'ev-ev2-v1'`)).toEqual({ type: 'baked_in', qty: 50, reason: 'Event count' });
    await expect(bo(db, owner, start('ev9', { copy_from: 'nothing' }))).rejects.toThrow();
  });

  it('keeps shops apart', async () => {
    const { db, owner, t1 } = await setup();
    await send(db, t1, step('start'));
    const other = await addShop(db);
    const theirOwner = await addUser(db, 'owner', undefined, other);
    expect((await as(db, theirOwner, (tx) => tx.query(`select * from events`))).rows).toEqual([]);
    expect((await as(db, owner, (tx) => tx.query(`select id from events`))).rows).toEqual([{ id: 'ev1' }]);
    await expect(bo(db, theirOwner, { op: 'end', id: 'ev1' })).rejects.toThrow('rejected: unknown event');
    await expect(bo(db, theirOwner, start('mine', { copy_from: 'ev1' }))).rejects.toThrow('rejected: unknown event');
    // The same id in another shop is its own event.
    await bo(db, theirOwner, start('ev1'));
    expect(await count(db, `select 1 from events`)).toBe(2);
    await expect(as(db, owner, (tx) => tx.query(`update events set name = 'x'`))).rejects.toThrow();
  });
});

describe('the payment QR picture', () => {
  it('accepts a data image or this shop\'s own photo address only', async () => {
    const { db } = await setup();
    const set = (url: string) => db.query(`update payment_types set qr_image_url = $1 where id = 'duitnow'`, [url]);
    await set('data:image/png;base64,AAAA');
    await set(`https://x.supabase.co/storage/v1/object/public/product-photos/${DEFAULT_SHOP}/abc.jpg`);
    const other = await addShop(db);
    for (const bad of [
      'https://evil.test/qr.png',
      `https://x.supabase.co/storage/v1/object/public/product-photos/${other}/abc.jpg`,
      'data:text/html;base64,AAAA',
      'javascript:alert(1)',
    ]) {
      await expect(set(bad), bad).rejects.toThrow('rejected: bad qr image');
    }
  });
});
