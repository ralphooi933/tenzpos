// The PIN lock is five minutes of running time: the device's date and restarting the app change nothing.
import { describe, expect, it } from 'vitest';
import { PosDb } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { hashPin, unlockStaff } from '../../src/counter/services/pin';

const MIN = 60_000;

describe('the PIN lock', () => {
  it('is not skipped by moving the date forward, or by restarting, and ends after five minutes of running', async () => {
    let date = new Date(2026, 11, 24, 9, 0).getTime();
    let running = 1000;
    const start = (): Deps => ({
      db: new PosDb('pin-lock'), now: () => new Date(date), newId: () => crypto.randomUUID(), pinIterations: 1000, elapsed: () => running,
    });
    let deps = start();
    await deps.db.staff.put({ id: 'o', name: 'Aina', role: 'owner', active: true, pin: await hashPin('482913', 1000) });
    for (let i = 0; i < 5; i++) await unlockStaff(deps, '000001').catch(() => undefined);
    const locked = () => expect(unlockStaff(deps, '482913')).rejects.toMatchObject({ reason: 'locked' });

    date += 365 * 86_400_000;
    await locked();
    running += 3 * MIN;
    await locked();
    // Restarted: the running clock starts again, and the two minutes left are still to run.
    deps.db.close();
    deps = start();
    running = 50;
    date += 86_400_000;
    await locked();
    running += MIN;
    await locked();
    running += MIN;
    await expect(unlockStaff(deps, '482913')).resolves.toMatchObject({ id: 'o' });
  });
});
