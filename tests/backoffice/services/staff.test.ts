import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { verifyPin } from '../../../src/shared/pinHash';
import { addStaff, listStaff, renameStaff, setStaffActive, setStaffPin } from '../../../src/backoffice/services/staff';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, OWNER_PIN } from '../helpers';

describe('staff service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let ownerStaffId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    const o = await bootOwner(db);
    deps = o.deps;
    ownerStaffId = o.staffId;
  });

  const storedPin = async (id: string) =>
    (
      await db.query<{ pin: { saltB64: string; hashB64: string; iterations: number } }>(
        'select pin from staff where id = $1',
        [id],
      )
    ).rows[0]!.pin;

  it('lists staff by name without any PIN data', async () => {
    await addStaff(deps, { name: 'Zed', pin: '222222', role: 'staff' });
    await addStaff(deps, { name: 'Amy', pin: '333333', role: 'staff' });
    const list = await listStaff(deps);
    expect(list.map((s) => s.name)).toEqual(['Amy', 'Owner', 'Zed']);
    expect(list[0]).toEqual({ id: expect.any(String), name: 'Amy', role: 'staff', active: true, roleId: expect.any(String) });
    expect(JSON.stringify(list)).not.toMatch(/hashB64|saltB64|pin/i);
  });

  it('adds a member whose stored hash verifies and uses the deps iteration count', async () => {
    const s = await addStaff(deps, { name: '  Ben ', pin: '654321', role: 'staff' });
    expect(s).toEqual({ id: expect.any(String), name: 'Ben', role: 'staff', active: true, roleId: expect.any(String) });
    const pin = await storedPin(s.id);
    expect(pin.iterations).toBe(1000);
    expect(await verifyPin('654321', pin)).toBe(true);
    expect(await verifyPin('654322', pin)).toBe(false);
    expect(Object.keys(pin).sort()).toEqual(['hashB64', 'iterations', 'proofSaltB64', 'saltB64']);
  });

  it.each([['12345'], ['1234567'], ['12a456'], [''], [' 123456'], ['١٢٣٤٥٦']])('rejects the PIN %j', async (pin) => {
    await expect(addStaff(deps, { name: 'Ben', pin, role: 'staff' })).rejects.toThrow(ValidationError);
    expect(await listStaff(deps)).toHaveLength(1);
  });

  it('rejects a blank name', async () => {
    await expect(addStaff(deps, { name: '  ', pin: '654321', role: 'staff' })).rejects.toThrow(/name/i);
  });

  it('rejects a PIN already used by an active member, but not by an archived one', async () => {
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    await expect(addStaff(deps, { name: 'Cy', pin: '654321', role: 'staff' })).rejects.toThrow('PIN already in use');
    await expect(addStaff(deps, { name: 'Cy', pin: OWNER_PIN, role: 'staff' })).rejects.toThrow('PIN already in use');
    await setStaffActive(deps, ben.id, false);
    const cy = await addStaff(deps, { name: 'Cy', pin: '654321', role: 'staff' });
    expect(cy.active).toBe(true);
  });

  it('setStaffPin allows the member own current PIN, refuses another active PIN, and replaces the hash', async () => {
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    await addStaff(deps, { name: 'Cy', pin: '111222', role: 'staff' });
    const before = await storedPin(ben.id);
    await setStaffPin(deps, ben.id, '654321');
    const same = await storedPin(ben.id);
    expect(await verifyPin('654321', same)).toBe(true);
    expect(same.saltB64).not.toBe(before.saltB64);
    await expect(setStaffPin(deps, ben.id, '111222')).rejects.toThrow('PIN already in use');
    await expect(setStaffPin(deps, ben.id, '12')).rejects.toThrow(ValidationError);
    await setStaffPin(deps, ben.id, '999000');
    expect(await verifyPin('999000', await storedPin(ben.id))).toBe(true);
    expect(await verifyPin('654321', await storedPin(ben.id))).toBe(false);
  });

  it('setStaffPin on an unknown member says so', async () => {
    await expect(setStaffPin(deps, 'nope', '999000')).rejects.toThrow('Staff member not found');
  });

  it('renames, trimming, and refuses a blank name', async () => {
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    await renameStaff(deps, ben.id, '  Benny ');
    expect((await listStaff(deps)).find((s) => s.id === ben.id)!.name).toBe('Benny');
    await expect(renameStaff(deps, ben.id, ' ')).rejects.toThrow(/name/i);
    await expect(renameStaff(deps, 'nope', 'X')).rejects.toThrow('Staff member not found');
  });

  it('archives a member without deleting the row', async () => {
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    await setStaffActive(deps, ben.id, false);
    expect((await listStaff(deps)).find((s) => s.id === ben.id)!.active).toBe(false);
  });

  it('restoring a member needs a new PIN, checked like any other', async () => {
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    await setStaffActive(deps, ben.id, false);
    await addStaff(deps, { name: 'Cy', pin: '654321', role: 'staff' });
    await expect(setStaffActive(deps, ben.id, true)).rejects.toThrow(/new PIN/);
    await expect(setStaffActive(deps, ben.id, true, '654321')).rejects.toThrow('PIN already in use');
    await setStaffActive(deps, ben.id, true, '777888');
    expect((await listStaff(deps)).find((s) => s.id === ben.id)!.active).toBe(true);
    expect(await verifyPin('777888', await storedPin(ben.id))).toBe(true);
  });

  it('surfaces the last-owner rule as a readable message and leaves the owner active', async () => {
    await expect(setStaffActive(deps, ownerStaffId, false)).rejects.toThrow(/last owner/);
    await expect(setStaffActive(deps, ownerStaffId, false)).rejects.toThrow(ValidationError);
    expect((await listStaff(deps)).find((s) => s.id === ownerStaffId)!.active).toBe(true);
  });

  it('lets a second owner be added, and then the first be archived', async () => {
    const second = await addStaff(deps, { name: 'Co-owner', pin: '135790', role: 'owner' });
    await setStaffActive(deps, ownerStaffId, false);
    await expect(setStaffActive(deps, second.id, false)).rejects.toThrow(/last owner/);
  });
});
