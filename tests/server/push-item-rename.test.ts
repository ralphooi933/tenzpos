import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

let db: PGlite;
let owner: string;
let t1: string;

const push = (user: string, p: Json) => fx.push(db, user, 'sync_push_item_rename', p);
const action = (over: Json = {}): Json => {
  const a: Json = { action_id: randomUUID(), approved_by: 'own1', item_id: 'i1', name: 'Sourdough', variant_id: 'v1', ...over };
  return typeof a.approved_by === 'string' ? fx.approve(a, 'item_rename', a.approved_by) : a;
};
const name = async (table: 'items' | 'variants', id: string) => (await fx.one<{ name: string }>(db, `select name from ${table} where id = '${id}'`)).name;

const server1 = sharedServer();
beforeEach(async () => {
  db = server1();
  ({ owner, t1 } = await fx.seedPushServer(db));
  // A single-variant item: its variant carries the item's name.
  await db.exec(`
    update items set name = 'Loaf';
    update variants set name = 'Loaf' where id = 'v1';
    insert into items (id, name, category_id) values ('i2', 'Bagel', 'c1');
  `);
});

describe('sync_push_item_rename', () => {
  it('renames the item and its same-named default variant, and logs both for pull', async () => {
    const before = await fx.count(db, `select * from change_log where (table_name = 'items' and row_id = 'i1') or (table_name = 'variants' and row_id = 'v1')`);
    expect(await push(t1, action({ name: '  Sourdough  ' }))).toEqual({ status: 'ok' });
    expect(await name('items', 'i1')).toBe('Sourdough');
    expect(await name('variants', 'v1')).toBe('Sourdough');
    expect(await name('variants', 'v1c')).toBe('Whole (clearance)');
    expect(await fx.count(db, `select * from change_log where (table_name = 'items' and row_id = 'i1') or (table_name = 'variants' and row_id = 'v1')`)).toBeGreaterThan(before);
  });

  it('leaves a named variant alone', async () => {
    await db.exec(`update variants set name = 'Whole' where id = 'v1'`);
    await push(t1, action());
    expect(await name('items', 'i1')).toBe('Sourdough');
    expect(await name('variants', 'v1')).toBe('Whole');
  });

  it('is idempotent on a repeat of the action', async () => {
    const a = action();
    await push(t1, a);
    await db.exec(`update items set name = 'Other' where id = 'i1'`);
    expect((await push(t1, a)).status).toBe('duplicate');
    expect(await name('items', 'i1')).toBe('Other');
  });

  it('refuses an approver without the catalog permission (a cashier), an unknown approver and a missing one', async () => {
    await db.exec(`insert into staff (id, name, role, pin) values ('csh1', 'Cashier', 'staff', '{}')`);
    await expect(push(t1, action({ approved_by: 'csh1' }))).rejects.toThrow('rejected: owner approval needed');
    await expect(push(t1, action({ approved_by: 'nobody' }))).rejects.toThrow('rejected: owner approval needed');
    await expect(push(t1, action({ approved_by: null }))).rejects.toThrow('rejected: owner approval needed');
    await db.exec(`insert into staff (id, name, role, pin) values ('own2', 'Owner 2', 'owner', '{}'); update staff set active = false where id = 'own1'`);
    await expect(push(t1, action())).rejects.toThrow('rejected: owner approval needed');
    expect(await name('items', 'i1')).toBe('Loaf');
  });

  it('refuses an empty, blank or over-60 name', async () => {
    await expect(push(t1, action({ name: '' }))).rejects.toThrow('rejected: bad name');
    await expect(push(t1, action({ name: '   ' }))).rejects.toThrow('rejected: bad name');
    await expect(push(t1, action({ name: 'x'.repeat(61) }))).rejects.toThrow('rejected: bad name');
    expect(await push(t1, action({ name: 'x'.repeat(60) }))).toEqual({ status: 'ok' });
  });

  it('refuses a name another active item in the category has, case-insensitively', async () => {
    await expect(push(t1, action({ name: ' bagel ' }))).rejects.toThrow('rejected: duplicate name');
    await db.exec(`update items set active = false where id = 'i2'`);
    expect(await push(t1, action({ name: 'bagel' }))).toEqual({ status: 'ok' });
  });

  it('refuses an unknown item and a bad payload', async () => {
    await expect(push(t1, action({ item_id: 'ghost' }))).rejects.toThrow('rejected: unknown item');
    await expect(push(t1, action({ item_id: 5 }))).rejects.toThrow('rejected: bad payload');
    await expect(push(t1, action({ name: 5 }))).rejects.toThrow('rejected: bad payload');
  });

  it('refuses the owner and anon', async () => {
    await expect(push(owner, action())).rejects.toThrow('rejected: not a device');
    await expect(
      as(db, null, (tx) => tx.query(`select sync_push_item_rename($1::jsonb)`, [JSON.stringify(action())])),
    ).rejects.toThrow(/permission denied/);
  });
});
