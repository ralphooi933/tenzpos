import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

let db: PGlite;
let owner: string;
let t1: string;

const push = (user: string, p: Json) => fx.push(db, user, 'sync_push_category_order', p);
const order = (ids: string[], device = 'T1') => ids.map((id) => ({ id, device_id: device }));
const action = (ids: string[], device = 'T1'): Json => ({ action_id: randomUUID(), order: order(ids, device) });
const sorts = async () =>
  (await db.query<{ id: string; sort_order: number }>(`select id, sort_order from categories order by sort_order, id`)).rows.map(
    (r) => `${r.id}:${r.sort_order}`,
  );

const server1 = sharedServer();
beforeEach(async () => {
  db = server1();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await db.exec(`insert into categories (id, name, sort_order) values ('c2', 'Cake', 5), ('c3', 'Drink', 9)`);
});

describe('sync_push_category_order', () => {
  it('sets sort_order to the position in the list and bumps updated_at', async () => {
    const before = await fx.one<{ u: string }>(db, `select updated_at::text as u from categories where id = 'c3'`);
    expect(await push(t1, action(['c3', 'c1', 'c2']))).toEqual({ status: 'ok' });
    expect(await sorts()).toEqual(['c3:0', 'c1:1', 'c2:2']);
    const after = await fx.one<{ u: string }>(db, `select updated_at::text as u from categories where id = 'c3'`);
    expect(after.u).not.toBe(before.u);
    expect(await fx.count(db, `select * from change_log where table_name = 'categories' and row_id = 'c3'`)).toBeGreaterThan(0);
  });

  it('is idempotent on a repeat of the action', async () => {
    const a = action(['c2', 'c1', 'c3']);
    await push(t1, a);
    await db.query(`update categories set sort_order = 7 where id = 'c1'`);
    expect((await push(t1, a)).status).toBe('duplicate');
    expect(await fx.one(db, `select sort_order from categories where id = 'c1'`)).toEqual({ sort_order: 7 });
  });

  it('ignores ids the server does not know', async () => {
    expect(await push(t1, action(['ghost', 'c2', 'c1']))).toEqual({ status: 'ok' });
    expect(await fx.count(db, `select * from categories where id = 'ghost'`)).toBe(0);
    expect(await fx.one(db, `select sort_order from categories where id = 'c2'`)).toEqual({ sort_order: 1 });
  });

  it('rejects an empty list, a duplicate id and a non-text id', async () => {
    await expect(push(t1, action([]))).rejects.toThrow('rejected: bad payload');
    await expect(push(t1, action(['c1', 'c1']))).rejects.toThrow('rejected: bad payload');
    await expect(push(t1, { action_id: randomUUID(), order: [{ id: 5, device_id: 'T1' }] })).rejects.toThrow('rejected: bad payload');
    await expect(push(t1, { action_id: randomUUID(), order: 'c1' })).rejects.toThrow('rejected: bad payload');
  });

  it("rejects a payload whose device_id is not the caller's", async () => {
    await expect(push(t1, action(['c1'], 'T2'))).rejects.toThrow('rejected: wrong device');
  });

  it('refuses the owner and anon', async () => {
    await expect(push(owner, action(['c1']))).rejects.toThrow('rejected: not a device');
    await expect(
      as(db, null, (tx) => tx.query(`select sync_push_category_order($1::jsonb)`, [JSON.stringify(action(['c1']))])),
    ).rejects.toThrow(/permission denied/);
  });
});
