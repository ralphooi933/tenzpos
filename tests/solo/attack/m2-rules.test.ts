// Attack: the backup's rules and the PIN lock when the tablet's clock is wrong, weak passwords, and names cut in half.
// Each test states what should be true.
import { describe, expect, it } from 'vitest';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { hashPin, unlockStaff } from '../../../src/counter/services/pin';
import { DriveClient } from '../../../src/solo/backup/drive';
import { passwordProblem } from '../../../src/solo/backup/format';
import { dueReason, health, prune } from '../../../src/solo/backup/rules';
import { fakeDrive } from '../fakeDrive';

const DAY = 86_400_000;
const now = new Date(2026, 11, 24, 18, 0);
const iso = (t: number) => new Date(t).toISOString();

describe('a wrong clock', () => {
  it('[S1] never throws away the backup that was just made, when the clock fell back to an old date', () => {
    const old = Array.from({ length: 70 }, (_, i) => ({ id: `d${i}`, createdAt: iso(now.getTime() - i * DAY), good: true }));
    const kept = old.filter((f) => !prune(old).includes(f));
    const justMade = { id: 'just-made', createdAt: iso(new Date(2015, 0, 1, 9, 0).getTime()), good: true };
    // The dates alone cannot tell which copy was just made: the service says so.
    expect(prune([...kept, justMade], { now: new Date(justMade.createdAt), justMade: (f) => f.id === 'just-made' }).map((f) => f.id)).not.toContain('just-made');
  });

  it('[S4] retries a failed backup after the clock is put right', () => {
    const due = dueReason({
      now, lastSnapshotAt: iso(now.getTime() - 5 * DAY), lastAttemptAt: iso(new Date(2036, 0, 1).getTime()), failed: true,
      lastShiftClosedAt: iso(now.getTime() - 3600_000), idleMs: 10 * 60_000, selling: false,
    });
    expect(due).not.toBeNull();
  });

  it('[S3] does not call a last backup dated in the future fine', () => {
    expect(health(now, iso(new Date(2036, 0, 1).getTime()), iso(now.getTime() - 90 * DAY))).not.toBe('ok');
  });

  it('[S5] does not lock everyone out for years when the clock is put right after five wrong PINs', async () => {
    let clock = new Date(2036, 0, 1, 9, 0).getTime();
    let running = 0; // the forward-only clock, which the date does not touch
    const deps: Deps = { db: new PosDb('m2-lock'), now: () => new Date(clock), newId: () => crypto.randomUUID(), pinIterations: 1000, elapsed: () => running };
    await deps.db.staff.put({ id: 'o', name: 'Aina', role: 'owner', active: true, pin: await hashPin('482913', 1000) });
    for (let i = 0; i < 5; i++) await unlockStaff(deps, '000001').catch(() => undefined);
    clock = now.getTime();
    // Putting the date right does not skip the lock, and does not stretch it: five minutes later the owner is in.
    await expect(unlockStaff(deps, '482913')).rejects.toMatchObject({ reason: 'locked' });
    running += 5 * 60_000;
    await expect(unlockStaff(deps, '482913')).resolves.toMatchObject({ id: 'o' });
  });
});

describe('the backup password', () => {
  it.each(['12345678', 'password', '11111111'])('[S9] refuses %s, which is guessed first', (p) => {
    expect(passwordProblem(p, p, '')).not.toBeNull();
  });
});

describe('names sent to Google Drive', () => {
  it('[S11] does not cut an emoji in half', async () => {
    const drive = fakeDrive();
    let sent = '';
    const spy = (async (u: string, init: RequestInit) => {
      if (String(u).includes('uploadType=resumable')) sent = String(init.body);
      return drive.fetch(u, init);
    }) as typeof fetch;
    const shopName = `${'K'.repeat(29)}\u{1F370} Bakery`;
    await new DriveClient(drive.tokens, { fetch: spy, sleep: async () => undefined })
      .upload(new Uint8Array(10), { name: 'a.tenzpos', shopId: 's', shopName, createdAt: iso(now.getTime()) });
    const name = (JSON.parse(sent) as { appProperties: { shopName: string } }).appProperties.shopName;
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name)).toBe(false);
  });
});
