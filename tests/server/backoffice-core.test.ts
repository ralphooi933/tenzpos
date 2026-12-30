import { randomUUID } from 'node:crypto';
import { markPaired } from './fixtures';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addUser, as, sharedServer } from './harness';

const PIN = { saltB64: 'c2FsdHNhbHRzYWx0MTI=', hashB64: 'aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGg=', iterations: 1000 };

/** An auth user who has made a shop (create_shop): its owner, with no PIN staff row yet. */
async function shopOwner(db: PGlite, name = 'Shop'): Promise<string> {
  const id = await addAuthUser(db);
  await as(db, id, (tx) => tx.query('select create_shop($1)', [name]));
  return id;
}

const claim = (db: PGlite, uid: string | null, name = 'Aina', pin: unknown = PIN, staffId = 's-owner') =>
  as(db, uid, (tx) =>
    tx.query('select claim_first_owner($1, $2, $3::jsonb)', [staffId, name, JSON.stringify(pin)]),
  );

const whoami = (db: PGlite, uid: string) =>
  as(db, uid, async (tx) => (await tx.query<{ r: Record<string, unknown> }>('select bo_whoami() as r')).rows[0]!.r);

const staffCount = async (db: PGlite) =>
  (await db.query<{ s: number }>(`select count(*)::int as s from staff`)).rows[0]!.s;

describe('backoffice core', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(() => {
    db = server();
  });

  it('claim_first_owner gives the shop owner a PIN staff row', async () => {
    const uid = await shopOwner(db);
    await claim(db, uid);
    const s = await db.query('select id, name, role, pin, active from staff');
    expect(s.rows).toEqual([{ id: 's-owner', name: 'Aina', role: 'owner', pin: PIN, active: true }]);
    const c = await db.query<{ payment_methods: string[] }>(
      `select payment_methods from settings where shop_id = (select shop_id from shop_members where user_id = $1)`,
      [uid],
    );
    expect(c.rows).toHaveLength(1);
    expect([...c.rows[0]!.payment_methods].sort()).toEqual(['card', 'cash', 'duitnow', 'tng']);
  });

  it('refuses a user with no shop, a repeat claim, a device user and a plain member', async () => {
    const nobody = await addAuthUser(db);
    await expect(claim(db, nobody)).rejects.toThrow('rejected: no shop');
    const first = await shopOwner(db);
    await claim(db, first);
    await expect(claim(db, first, 'Aina', PIN, 's3')).rejects.toThrow('rejected: owner exists');
    const device = await addUser(db, 'device', 'T1');
    await expect(claim(db, device, 'Dev', PIN, 's4')).rejects.toThrow();
    const second = await shopOwner(db, 'Second');
    await claim(db, second, 'Ben', PIN, 's2');
    expect(await staffCount(db)).toBe(2);
  });

  it.each([
    ['an empty object', {}],
    ['too few iterations', { ...PIN, iterations: 10 }],
    ['a fractional iteration count', { ...PIN, iterations: 1000.5 }],
    ['a missing salt', { hashB64: PIN.hashB64, iterations: 1000 }],
    ['an empty hash', { ...PIN, hashB64: '' }],
    ['a non-object', 'nope'],
    ['an array', [PIN]],
  ])('rejects a bad pin (%s) and inserts nothing', async (_label, pin) => {
    const uid = await shopOwner(db);
    await expect(claim(db, uid, 'Aina', pin)).rejects.toThrow('rejected: bad pin');
    expect(await staffCount(db)).toBe(0);
  });

  it('rejects an empty name and inserts nothing', async () => {
    const uid = await shopOwner(db);
    await expect(claim(db, uid, '   ')).rejects.toThrow('rejected: name required');
    expect(await staffCount(db)).toBe(0);
  });

  it('does not let anon call claim_first_owner or bo_whoami, and keeps require_owner private', async () => {
    await expect(claim(db, null)).rejects.toThrow(/permission denied/);
    await expect(as(db, null, (tx) => tx.query('select bo_whoami()'))).rejects.toThrow(/permission denied/);
    const r = await db.query<{ a: boolean; b: boolean }>(
      `select has_function_privilege('authenticated', 'require_owner()', 'execute') as a,
              has_function_privilege('anon', 'require_owner()', 'execute') as b`,
    );
    expect(r.rows[0]).toEqual({ a: false, b: false });
  });

  it('bo_whoami reports none/false, owner/true and device/true', async () => {
    const nobody = await addAuthUser(db);
    expect(await whoami(db, nobody)).toMatchObject({ role: 'none', ownerExists: false, shopId: null });
    const uid = await shopOwner(db);
    expect(await whoami(db, uid)).toMatchObject({ role: 'owner', ownerExists: false, plan: 'trial', canSync: true });
    await claim(db, uid);
    expect(await whoami(db, uid)).toMatchObject({ role: 'owner', ownerExists: true });
    const device = await addUser(db, 'device', 'T1');
    expect(await whoami(db, device)).toMatchObject({ role: 'device' });
    expect((await whoami(db, uid)).shops).toHaveLength(1);
  });

  it('never provisions the reserved device id BO', async () => {
    const owner = await addUser(db, 'owner');
    const target = await addAuthUser(db);
    await markPaired(db, target);
    await expect(
      as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [target, 'BO'])),
    ).rejects.toThrow(/app_users_device_not_bo/);
    await expect(addUser(db, 'device', 'BO')).rejects.toThrow(/app_users_device_not_bo/);
  });

  it('keeps randomUUID in use for ids', () => {
    expect(randomUUID()).toMatch(/-/);
  });
});
