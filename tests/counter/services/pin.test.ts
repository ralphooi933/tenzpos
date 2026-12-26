import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { PinError } from '../../../src/counter/services/errors';
import { hashPin, unlockStaff, verifyOwnerPin, verifyPin } from '../../../src/counter/services/pin';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PinError);
    expect((e as PinError).message).toBe((e as PinError).reason);
    return (e as PinError).reason;
  }
  throw new Error('expected rejection');
}

describe('PIN unlock and lockout', () => {
  let deps: T;
  beforeEach(async () => {
    deps = testDeps();
    await seedDemo(deps);
  });

  it('returns the staff member for a correct PIN', async () => {
    const s = await unlockStaff(deps, '222222');
    expect(s.name).toBe('Aina');
  });

  it('throws wrong for a wrong PIN', async () => {
    expect(await reason(unlockStaff(deps, '999999'))).toBe('wrong');
  });

  it('locks after 5 wrong PINs, even for the correct PIN', async () => {
    for (let i = 0; i < 4; i++) expect(await reason(unlockStaff(deps, '999999'))).toBe('wrong');
    expect(await reason(unlockStaff(deps, '999999'))).toBe('locked');
    expect(await reason(unlockStaff(deps, '222222'))).toBe('locked');
  });

  it('unlocks again after 5 minutes', async () => {
    for (let i = 0; i < 5; i++) await reason(unlockStaff(deps, '999999'));
    deps.advance(5 * 60_000);
    expect((await unlockStaff(deps, '222222')).name).toBe('Aina');
  });

  it('lockout persists across a reload (new Deps on the same db)', async () => {
    for (let i = 0; i < 5; i++) await reason(unlockStaff(deps, '999999'));
    const reloaded = { ...deps };
    expect(await reason(unlockStaff(reloaded, '222222'))).toBe('locked');
  });

  it('failures do not expire on their own and success resets the counter', async () => {
    for (let i = 0; i < 4; i++) await reason(unlockStaff(deps, '999999'));
    deps.advance(60 * 60_000);
    expect(await reason(unlockStaff(deps, '999999'))).toBe('locked');
    deps.advance(5 * 60_000);
    for (let i = 0; i < 4; i++) await reason(unlockStaff(deps, '999999'));
    await unlockStaff(deps, '222222');
    // counter reset: four more wrongs do not lock
    for (let i = 0; i < 4; i++) expect(await reason(unlockStaff(deps, '999999'))).toBe('wrong');
  });

  it('verifyOwnerPin rejects a staff PIN as wrong and accepts the owner', async () => {
    expect(await reason(verifyOwnerPin(deps, '222222'))).toBe('wrong');
    expect((await verifyOwnerPin(deps, '111111')).role).toBe('owner');
  });

  it('verifyOwnerPin shares the lockout counter', async () => {
    for (let i = 0; i < 3; i++) await reason(unlockStaff(deps, '999999'));
    await reason(verifyOwnerPin(deps, '222222'));
    expect(await reason(verifyOwnerPin(deps, '999999'))).toBe('locked');
  });

  it('throws format for non 6-digit PINs without counting a failure', async () => {
    for (const bad of ['12345', '1234567', 'abcdef', '12 456', '']) {
      expect(await reason(unlockStaff(deps, bad))).toBe('format');
    }
    for (let i = 0; i < 4; i++) expect(await reason(unlockStaff(deps, '999999'))).toBe('wrong');
  });

  it('ignores inactive staff', async () => {
    const aina = (await deps.db.staff.toArray()).find((s) => s.name === 'Aina')!;
    await deps.db.staff.update(aina.id, { active: false });
    expect(await reason(unlockStaff(deps, '222222'))).toBe('wrong');
  });
});

describe('a corrupt lock row fails closed', () => {
  let deps: T;
  beforeEach(async () => {
    deps = testDeps();
    await seedDemo(deps);
  });

  it.each([['garbage'], [''], ['2026-13-45T99:99:99Z']])('treats %j as locked and rewrites it to a real lock', async (bad) => {
    await deps.db.meta.put({ key: 'pinLockUntil', value: bad });
    expect(await reason(unlockStaff(deps, '222222'))).toBe('locked');
    const stored = (await deps.db.meta.get('pinLockUntil'))!.value as string;
    expect(new Date(stored).toISOString()).toBe(new Date(deps.now().getTime() + 5 * 60_000).toISOString());
    // Still locked a moment later, and open again once the real lock has run out.
    deps.advance(60_000);
    expect(await reason(unlockStaff(deps, '222222'))).toBe('locked');
    deps.advance(5 * 60_000);
    expect((await unlockStaff(deps, '222222')).name).toBe('Aina');
  });

  it('treats a non-text value as locked too, and locks owner checks', async () => {
    await deps.db.meta.put({ key: 'pinLockUntil', value: 12345 });
    expect(await reason(verifyOwnerPin(deps, '111111'))).toBe('locked');
    expect(typeof (await deps.db.meta.get('pinLockUntil'))!.value).toBe('string');
  });

  it('an expired real lock still opens, and a missing row is not a lock', async () => {
    await deps.db.meta.put({ key: 'pinLockUntil', value: '2026-11-19T00:00:00.000Z' });
    expect((await unlockStaff(deps, '222222')).name).toBe('Aina');
    await deps.db.meta.delete('pinLockUntil');
    expect((await unlockStaff(deps, '222222')).name).toBe('Aina');
  });
});

describe('verifyPin', () => {
  it('is true for the right PIN and false for wrong PIN or tampered hash', async () => {
    const h = await hashPin('123456', 1000);
    expect(await verifyPin('123456', h)).toBe(true);
    expect(await verifyPin('123457', h)).toBe(false);
    const bytes = atob(h.hashB64).split('');
    bytes[0] = String.fromCharCode(bytes[0]!.charCodeAt(0) ^ 1);
    expect(await verifyPin('123456', { ...h, hashB64: btoa(bytes.join('')) })).toBe(false);
    expect(await verifyPin('123456', { ...h, iterations: 1001 })).toBe(false);
  });
});
