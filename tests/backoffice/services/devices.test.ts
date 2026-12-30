import { beforeEach, describe, expect, it } from 'vitest';
import { markPaired } from '../../server/fixtures';
import type { PGlite } from '@electric-sql/pglite';
import { listDevices, provisionDevice, revokeDevice } from '../../../src/backoffice/services/devices';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner } from '../helpers';

describe('devices service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('lists nothing, then a provisioned tablet that has not reported', async () => {
    expect(await listDevices(deps)).toEqual([]);
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 't1');
    expect(await listDevices(deps)).toEqual([
      {
        userId: u.userId,
        email: u.email,
        deviceId: 'T1',
        revokedAt: null,
        reportedAt: null,
        pendingActions: null,
        problems: null,
        appVersion: null,
        outletId: expect.any(String),
        outletName: 'Test shop',
        hasOpenShift: false,
      },
    ]);
  });

  it('shows the report a tablet sent', async () => {
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 'T1');
    await db.query(`insert into device_status values ('T1', '2026-11-25T01:00:00Z', 2, 1, '1.0')`);
    const [d] = await listDevices(deps);
    expect(d).toMatchObject({ pendingActions: 2, problems: 1, appVersion: '1.0' });
    expect(new Date(d!.reportedAt!).toISOString()).toBe('2026-11-25T01:00:00.000Z');
  });

  it.each([['BO'], ['bo'], [''], ['T 1'], ['TOOLONGID1'], ['T-1']])(
    'refuses the device id %j before calling the server',
    async (id) => {
      const u = await addFreshUser(db, false);
      await markPaired(db, u.userId);
      await expect(provisionDevice(deps, u.email, id)).rejects.toThrow(ValidationError);
      expect(await listDevices(deps)).toEqual([]);
    },
  );

  it('refuses a blank email, and says so for an unknown login', async () => {
    await expect(provisionDevice(deps, '  ', 'T1')).rejects.toThrow(/email/i);
    await expect(provisionDevice(deps, 'ghost@bakery.local', 'T1')).rejects.toThrow(/No login with that email/);
  });

  it('refuses an id another tablet has', async () => {
    const a = await addFreshUser(db, false);
    await markPaired(db, a.userId);
    const b = await addFreshUser(db, false);
    await markPaired(db, b.userId);
    await provisionDevice(deps, a.email, 'T1');
    await expect(provisionDevice(deps, b.email, 'T1')).rejects.toThrow(/already in use/);
  });

  it('revokes, then re-provisioning brings it back', async () => {
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 'T1');
    await revokeDevice(deps, 'T1');
    expect((await listDevices(deps))[0]!.revokedAt).not.toBeNull();
    await provisionDevice(deps, u.email, 'T1');
    expect((await listDevices(deps))[0]!.revokedAt).toBeNull();
  });

  it('says so when revoking an unknown device', async () => {
    await expect(revokeDevice(deps, 'ZZ')).rejects.toThrow(/unknown device/i);
  });
});
