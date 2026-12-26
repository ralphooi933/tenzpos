import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { renameItem } from '../../../src/counter/services/itemRename';
import { openShift } from '../../../src/counter/services/shift';
import { exportBackup, importBackup } from '../../../src/counter/sync/backup';
import { toServer } from '../../../src/counter/sync/mapping';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let ownerId: string;

const transport = () => pgliteTransport(server, device);
const queued = () => deps.db.outbox.where('kind').equals('item_rename').toArray();
const rename = (name: string, itemId = 'croissant') => renameItem(deps, { itemId, name, approvedBy: ownerId });

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  const seeded = await seedDemo(deps);
  ownerId = seeded.ownerId;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, seeded.staffIds[0]!, 10000);
  await pushOutbox(deps, transport(), 'T1');
  await pullChanges(deps, transport());
});

describe('renameItem', () => {
  it('renames the item and its same-named variant, and queues one item_rename with the owner', async () => {
    await rename('  Plain Croissant ');
    expect((await deps.db.items.get('croissant'))!.name).toBe('Plain Croissant');
    expect((await deps.db.variants.get('croissant'))!.name).toBe('Plain Croissant');
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({
      kind: 'item_rename', itemId: 'croissant', name: 'Plain Croissant', variantId: 'croissant', approvedBy: ownerId,
    });
    expect(toServer(rows[0]!.payload, 'T1')).toMatchObject({
      rpc: 'sync_push_item_rename',
      payload: { item_id: 'croissant', name: 'Plain Croissant', variant_id: 'croissant', approved_by: ownerId },
    });
  });

  it('refuses an empty name, one over 60 characters and one used in the same category', async () => {
    await expect(rename('   ')).rejects.toThrow('Enter a name');
    await expect(rename('x'.repeat(61))).rejects.toThrow('at most 60');
    const other = (await deps.db.items.toArray()).find((i) => i.id !== 'croissant' && i.categoryId === 'pastry' && i.active)!;
    await expect(rename(` ${other.name.toUpperCase()} `)).rejects.toThrow('already has that name');
    expect(await queued()).toHaveLength(0);
    expect((await deps.db.items.get('croissant'))!.name).toBe('Butter Croissant');
  });

  it('queues nothing when the name is unchanged', async () => {
    await rename('Butter Croissant');
    expect(await queued()).toHaveLength(0);
  });

  it('leaves a named variant alone', async () => {
    const item = (await deps.db.items.get('croissant'))!;
    await deps.db.variants.put({ ...(await deps.db.variants.get('croissant'))!, name: 'Large' });
    await rename('Plain Croissant');
    expect((await deps.db.variants.get('croissant'))!.name).toBe('Large');
    expect((await queued())[0]!.payload).toMatchObject({ variantId: null });
    expect(item.name).toBe('Butter Croissant');
  });

  it('reaches the server on push and comes back unchanged on pull', async () => {
    await rename('Plain Croissant');
    expect((await pushOutbox(deps, transport(), 'T1')).problems).toBe(0);
    expect((await server.query<{ name: string }>(`select name from items where id = 'croissant'`)).rows[0]!.name).toBe('Plain Croissant');
    expect((await server.query<{ name: string }>(`select name from variants where id = 'croissant'`)).rows[0]!.name).toBe('Plain Croissant');
    await pullChanges(deps, transport());
    expect((await deps.db.items.get('croissant'))!.name).toBe('Plain Croissant');
    expect((await deps.db.variants.get('croissant'))!.name).toBe('Plain Croissant');
    expect(await deps.db.outbox.count()).toBe(0);
  });

  it('is refused by the server when the approver is not an owner, and the action is flagged as a problem', async () => {
    const aina = (await deps.db.staff.toArray()).find((s) => s.role === 'staff')!.id;
    await server.exec(`update staff set role_id = (select id from shop_roles where preset = 'cashier') where id = '${aina}'`);
    await renameItem(deps, { itemId: 'croissant', name: 'Plain Croissant', approvedBy: aina });
    expect((await pushOutbox(deps, transport(), 'T1')).problems).toBeGreaterThan(0);
    expect((await server.query<{ name: string }>(`select name from items where id = 'croissant'`)).rows[0]!.name).toBe('Butter Croissant');
  });

  it('a pull before the push does not put the old name back', async () => {
    await rename('Plain Croissant');
    // The server rows change meanwhile (a back-office edit), so the pull carries the item and variant.
    await server.query(`update items set updated_at = now() where id = 'croissant'`);
    await server.query(`update variants set updated_at = now() where item_id = 'croissant'`);
    await pullChanges(deps, transport());
    expect((await deps.db.items.get('croissant'))!.name).toBe('Plain Croissant');
    expect((await deps.db.variants.get('croissant'))!.name).toBe('Plain Croissant');
    await pushOutbox(deps, transport(), 'T1');
    await pullChanges(deps, transport());
    expect((await deps.db.items.get('croissant'))!.name).toBe('Plain Croissant');
  });

  it('survives a backup export and import', async () => {
    await rename('Plain Croissant');
    const file = await exportBackup(deps);
    await deps.db.outbox.clear();
    await importBackup(deps, JSON.parse(JSON.stringify(file)));
    expect((await queued()).map((r) => r.payload)).toMatchObject([
      { kind: 'item_rename', itemId: 'croissant', name: 'Plain Croissant', variantId: 'croissant', approvedBy: ownerId },
    ]);
  });
});
