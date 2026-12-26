import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { claimFirstOwner, whoami } from '../../../src/backoffice/services/auth';
import { verifyPin, type PinHash } from '../../../src/shared/pinHash';
import { sharedServer } from '../../server/harness';
import { addFreshUser, testBoDeps } from '../helpers';

describe('auth service', () => {
  let db: PGlite;
  const server = sharedServer();
  beforeEach(() => {
    db = server();
  });

  async function freshDeps() {
    const { userId } = await addFreshUser(db);
    return testBoDeps(db, { userId });
  }

  it('whoami then claimFirstOwner round-trips to an owner whose stored hash verifies the PIN', async () => {
    const deps = await freshDeps();
    expect(await whoami(deps)).toMatchObject({ role: 'owner', ownerExists: false });
    await claimFirstOwner(deps, { name: '  Aina  ', pin: '123456' });
    expect(await whoami(deps)).toMatchObject({ role: 'owner', ownerExists: true });
    const staff = await db.query<{ name: string; role: string; pin: PinHash }>('select name, role, pin from staff');
    expect(staff.rows).toHaveLength(1);
    expect(staff.rows[0]).toMatchObject({ name: 'Aina', role: 'owner' });
    expect(await verifyPin('123456', staff.rows[0]!.pin)).toBe(true);
    expect(await verifyPin('654321', staff.rows[0]!.pin)).toBe(false);
  });

  it.each(['12345', '12345a', '1234567', ''])('rejects the PIN %j before any call', async (pin) => {
    const deps = await freshDeps();
    const rpc = vi.spyOn(deps.gw, 'rpc');
    await expect(claimFirstOwner(deps, { name: 'Aina', pin })).rejects.toThrow(/six digits/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects a blank name before any call', async () => {
    const deps = await freshDeps();
    const rpc = vi.spyOn(deps.gw, 'rpc');
    await expect(claimFirstOwner(deps, { name: '  ', pin: '123456' })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('surfaces the server rejection when an owner already exists', async () => {
    const deps = await freshDeps();
    await claimFirstOwner(deps, { name: 'Aina', pin: '123456' });
    await expect(claimFirstOwner(deps, { name: 'Ben', pin: '654321' })).rejects.toMatchObject({
      kind: 'rejected',
      reason: 'owner exists',
    });
  });

  it('surfaces the server rejection for a user with no shop', async () => {
    const { userId } = await addFreshUser(db, false);
    await expect(claimFirstOwner(testBoDeps(db, { userId }), { name: 'Eve', pin: '123456' })).rejects.toMatchObject({
      kind: 'rejected',
      reason: 'no shop',
    });
    expect((await db.query('select 1 from staff')).rows).toHaveLength(0);
  });
});
