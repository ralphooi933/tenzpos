import { randomUUID } from 'node:crypto';
import { markPaired } from './fixtures';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, DEFAULT_SHOP, sharedServer } from './harness';

const PIN = { saltB64: 'c2FsdHNhbHRzYWx0MTI=', hashB64: 'aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGg=', iterations: 1000 };

async function addStaff(db: PGlite, id: string, role: 'owner' | 'staff', active = true) {
  await db.query(`insert into staff (id, name, role, pin, active) values ($1, $1, $2, $3::jsonb, $4)`, [
    id,
    role,
    JSON.stringify(PIN),
    active,
  ]);
}

/** A login with no role yet, with a known email (what the owner makes in Studio for a tablet). */
async function login(db: PGlite, email: string): Promise<string> {
  const id = randomUUID();
  await db.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
  await markPaired(db, id);
  return id;
}

describe('backoffice devices: last owner guard', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(() => {
    db = server();
  });

  it('refuses to deactivate, demote or delete the last active owner', async () => {
    await addStaff(db, 'o1', 'owner');
    await addStaff(db, 's1', 'staff');
    await expect(db.query(`update staff set active = false where id = 'o1'`)).rejects.toThrow('rejected: last owner');
    await expect(db.query(`update staff set role = 'staff' where id = 'o1'`)).rejects.toThrow('rejected: last owner');
    await expect(db.query(`delete from staff where id = 'o1'`)).rejects.toThrow('rejected: last owner');
    const r = await db.query(`select active, role from staff where id = 'o1'`);
    expect(r.rows).toEqual([{ active: true, role: 'owner' }]);
  });

  it('ignores an archived owner when counting, so the one active owner is still the last', async () => {
    await addStaff(db, 'o1', 'owner');
    await addStaff(db, 'o0', 'owner', false);
    await expect(db.query(`update staff set active = false where id = 'o1'`)).rejects.toThrow('rejected: last owner');
  });

  it('allows the change when another active owner remains, then guards the survivor', async () => {
    await addStaff(db, 'o1', 'owner');
    await addStaff(db, 'o2', 'owner');
    await db.query(`update staff set active = false where id = 'o1'`);
    await expect(db.query(`update staff set role = 'staff' where id = 'o2'`)).rejects.toThrow('rejected: last owner');
    await expect(db.query(`delete from staff where id = 'o2'`)).rejects.toThrow('rejected: last owner');
  });

  it('allows edits that keep the owner active, and any change to non-owners', async () => {
    await addStaff(db, 'o1', 'owner');
    await addStaff(db, 's1', 'staff');
    await db.query(`update staff set name = 'Boss', pin = $1::jsonb where id = 'o1'`, [JSON.stringify(PIN)]);
    await db.query(`update staff set active = false where id = 's1'`);
    await db.query(`delete from staff where id = 's1'`);
    expect((await db.query(`select id from staff`)).rows).toEqual([{ id: 'o1' }]);
  });

  it('applies to the owner through RLS too', async () => {
    const owner = await addUser(db, 'owner');
    await addStaff(db, 'o1', 'owner');
    await expect(as(db, owner, (tx) => tx.query(`update staff set active = false where id = 'o1'`))).rejects.toThrow(
      'rejected: last owner',
    );
  });
});

describe('backoffice devices: provisioning and report', () => {
  let db: PGlite;
  let owner: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    owner = await addUser(db, 'owner');
  });

  const provision = (uid: string | null, email: string, id: string) =>
    as(db, uid, (tx) => tx.query('select bo_provision_device($1, $2)', [email, id]));

  it('rejects the reserved BO id and an unknown login', async () => {
    await login(db, 't2@bakery.local');
    await expect(provision(owner, 't2@bakery.local', 'BO')).rejects.toThrow('rejected: reserved device id');
    await expect(provision(owner, 'nobody@bakery.local', 'T2')).rejects.toThrow('rejected: unknown login');
  });

  it('turns a known login into a device whose sync_bootstrap works', async () => {
    const uid = await login(db, 't2@bakery.local');
    await provision(owner, 'T2@Bakery.local ', 'T2');
    const u = await db.query(`select role, device_id, revoked_at from app_users where user_id = $1`, [uid]);
    expect(u.rows).toEqual([{ role: 'device', device_id: 'T2', revoked_at: null }]);
    const r = await as(db, uid, (tx) => tx.query<{ r: unknown }>(`select sync_bootstrap() as r`));
    expect(r.rows).toHaveLength(1);
  });

  it('revoke then re-provision clears revoked_at', async () => {
    const uid = await login(db, 't2@bakery.local');
    await provision(owner, 't2@bakery.local', 'T2');
    await as(db, owner, (tx) => tx.query(`select revoke_device('T2')`));
    const revoked = await db.query<{ revoked_at: string | null }>(`select revoked_at from app_users where user_id = $1`, [uid]);
    expect(revoked.rows[0]!.revoked_at).not.toBeNull();
    await provision(owner, 't2@bakery.local', 'T2');
    expect((await db.query(`select revoked_at from app_users where user_id = $1`, [uid])).rows).toEqual([
      { revoked_at: null },
    ]);
  });

  it('does not turn an owner login into a device', async () => {
    const o2 = await login(db, 'o2@bakery.local');
    await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [DEFAULT_SHOP, o2]);
    await expect(provision(owner, 'o2@bakery.local', 'T2')).rejects.toThrow('rejected: not a device user');
  });

  it('keeps provisioning and listing for the owner only', async () => {
    await login(db, 't2@bakery.local');
    const dev = await addUser(db, 'device', 'T1');
    await expect(provision(dev, 't2@bakery.local', 'T2')).rejects.toThrow('rejected: not owner');
    await expect(provision(null, 't2@bakery.local', 'T2')).rejects.toThrow();
    await expect(as(db, dev, (tx) => tx.query('select bo_list_devices()'))).rejects.toThrow('rejected: not owner');
  });

  const report = (uid: string, p: unknown) =>
    as(db, uid, (tx) => tx.query('select sync_report($1::jsonb)', [JSON.stringify(p)]));

  it('sync_report keeps one row per device and a second call updates it', async () => {
    const dev = await addUser(db, 'device', 'T1');
    await report(dev, { pending: 3, problems: 1, app_version: '1.2.0' });
    await report(dev, { pending: 0, problems: 0 });
    const r = await db.query(
      `select device_id, pending_actions, problems, app_version, reported_at is not null as ok from device_status`,
    );
    expect(r.rows).toEqual([{ device_id: 'T1', pending_actions: 0, problems: 0, app_version: null, ok: true }]);
  });

  it('sync_report refuses the owner, a revoked device and bad payloads', async () => {
    const dev = await addUser(db, 'device', 'T1');
    await expect(report(owner, { pending: 0, problems: 0 })).rejects.toThrow('rejected: not a device');
    for (const bad of [
      {},
      { pending: -1, problems: 0 },
      { pending: 0, problems: 1.5 },
      { pending: '3', problems: 0 },
      { pending: 0 },
      { pending: 0, problems: 0, app_version: 7 },
      [1, 2],
      'x',
    ]) {
      await expect(report(dev, bad)).rejects.toThrow('rejected: bad payload');
    }
    expect((await db.query('select 1 from device_status')).rows).toHaveLength(0);
    await db.query(`update app_users set revoked_at = now() where user_id = $1`, [dev]);
    await expect(report(dev, { pending: 0, problems: 0 })).rejects.toThrow('rejected: device revoked');
  });

  it('a device cannot read or write device_status directly', async () => {
    const dev = await addUser(db, 'device', 'T1');
    await db.query(`insert into device_status values ('T1', now(), 0, 0, null)`);
    const seen = await as(db, dev, async (tx) => (await tx.query('select * from device_status')).rows);
    expect(seen).toEqual([]);
    const seenByOwner = await as(db, owner, async (tx) => (await tx.query('select * from device_status')).rows);
    expect(seenByOwner).toHaveLength(1);
    await expect(
      as(db, dev, (tx) => tx.query(`update device_status set pending_actions = 9 where device_id = 'T1'`)),
    ).rejects.toThrow();
    await expect(
      as(db, owner, (tx) => tx.query(`insert into device_status values ('T9', now(), 0, 0, null)`)),
    ).rejects.toThrow();
  });

  it('bo_list_devices shows the email, revoke state and the report', async () => {
    const uid = await login(db, 't2@bakery.local');
    await provision(owner, 't2@bakery.local', 'T2');
    const quiet = await login(db, 't3@bakery.local');
    await provision(owner, 't3@bakery.local', 'T3');
    await as(db, owner, (tx) => tx.query(`select revoke_device('T3')`));
    await report(uid, { pending: 4, problems: 2, app_version: '1.0.0' });
    const r = await as(db, owner, (tx) => tx.query<{ r: Array<Record<string, unknown>> }>('select bo_list_devices() as r'));
    const list = r.rows[0]!.r;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      userId: uid,
      email: 't2@bakery.local',
      deviceId: 'T2',
      revokedAt: null,
      pendingActions: 4,
      problems: 2,
      appVersion: '1.0.0',
    });
    expect(typeof list[0]!.reportedAt).toBe('string');
    expect(list[1]).toMatchObject({
      userId: quiet,
      deviceId: 'T3',
      reportedAt: null,
      pendingActions: null,
      problems: null,
      appVersion: null,
    });
    expect(typeof list[1]!.revokedAt).toBe('string');
  });

  it('bo_list_devices is an empty array with no devices', async () => {
    const r = await as(db, owner, (tx) => tx.query<{ r: unknown }>('select bo_list_devices() as r'));
    expect(r.rows[0]!.r).toEqual([]);
  });
});
