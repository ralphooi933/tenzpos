import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { count, one, seedPushServer } from './fixtures';

const server = sharedServer();

async function setup() {
  const db = server();
  const users = await seedPushServer(db);
  await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
  return { db, ...users, manager: await addUser(db, 'manager') };
}

const set = (db: PGlite, user: string | null, edition: string) =>
  as(db, user, (tx) => tx.query(`update settings set edition = $1 where id = 'settings' returning edition`, [edition]));
const editionOf = async (db: PGlite, shop = DEFAULT_SHOP) =>
  (await one<{ edition: string }>(db, `select edition from settings where shop_id = $1`, [shop])).edition;

describe('settings.edition', () => {
  it('starts as full, is set by the owner, audited, and pulled by tablets', async () => {
    const { db, owner, t1 } = await setup();
    expect(await editionOf(db)).toBe('full');
    await set(db, owner, 'event');
    expect(await editionOf(db)).toBe('event');
    expect(await count(db, `select 1 from audit_log where action = 'settings.update' and after ->> 'edition' = 'event'`)).toBe(1);
    const pulled = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; row: { edition?: string } }> } }>('select sync_pull(0, 500) as r')).rows[0]!.r);
    expect(pulled.changes.filter((c) => c.table === 'settings').map((c) => c.row.edition)).toContain('event');
    await set(db, owner, 'full');
    expect(await editionOf(db)).toBe('full');
    await expect(set(db, owner, 'mega')).rejects.toThrow();
  });

  it('is refused to a manager and a tablet, who can still save the other settings', async () => {
    const { db, owner, manager, t1 } = await setup();
    await expect(set(db, manager, 'event')).rejects.toThrow('rejected: only the owner can change this');
    await as(db, manager, (tx) => tx.query(`update settings set phone = '012' where id = 'settings'`));
    // A tablet and a stranger change nothing.
    await set(db, t1, 'event').catch(() => undefined);
    await set(db, null, 'event').catch(() => undefined);
    expect(await editionOf(db)).toBe('full');
    // An upsert of other fields by a manager on an event shop leaves the edition alone.
    await set(db, owner, 'event');
    await as(db, manager, (tx) =>
      tx.query(`insert into settings (id, phone) values ('settings', '013') on conflict (shop_id) do update set phone = excluded.phone`),
    );
    expect(await editionOf(db)).toBe('event');
    await expect(set(db, manager, 'full')).rejects.toThrow('only the owner');
  });

  it('keeps shops apart', async () => {
    const { db, owner } = await setup();
    const other = await addShop(db);
    await db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [other]);
    const otherOwner = await addUser(db, 'owner', undefined, other);
    await set(db, otherOwner, 'event');
    expect(await editionOf(db, other)).toBe('event');
    expect(await editionOf(db)).toBe('full');
    // Aiming at the other shop's row by its id finds nothing.
    await as(db, owner, (tx) => tx.query(`update settings set edition = 'full' where shop_id = $1`, [other]));
    expect(await editionOf(db, other)).toBe('event');
  });

  it('is not switched over work in progress', async () => {
    const { db, owner } = await setup();
    await db.query(`insert into events (shop_id, id, name, starts_on, ends_on, status, device_id, started_at) values ($1, $2, 'Bazaar', '2026-11-21', '2026-11-23', 'running', 'BO', now())`, [DEFAULT_SHOP, randomUUID()]);
    await set(db, owner, 'event');
    await expect(set(db, owner, 'full')).rejects.toThrow('rejected: end the event first');
    await db.query(`update events set status = 'ended'`);
    await set(db, owner, 'full');
    await db.query(`insert into qr_settings (shop_id, enabled) values ($1, true) on conflict (shop_id) do update set enabled = true`, [DEFAULT_SHOP]);
    await expect(set(db, owner, 'event')).rejects.toThrow('rejected: turn QR ordering off first');
    expect(await editionOf(db)).toBe('full');
  });
});
