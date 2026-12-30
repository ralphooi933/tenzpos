// @vitest-environment node
// The backup file itself and the rules around it (no database).
import { describe, expect, it } from 'vitest';
import {
  BackupError, concat, decryptBackup, gzip, gunzip, keyInfoOf, newKey, openKey, passwordProblem, PBKDF2_ITERATIONS,
  readBackup, readU32, u32, writeBackup, type HeaderFields,
} from '../../src/solo/backup/format';
import { dueReason, health, IDLE_FOR, prune, when, type Schedule, type Stored } from '../../src/solo/backup/rules';

const fields: HeaderFields = {
  appVersion: '0.1.0', shopName: 'Kedai Aina', shopId: 's1', createdAt: '2026-12-24T10:00:00.000Z', schema: 'x', pgMajor: 17,
  dbVersion: 13, hint: 'my cat',
};
const data = new TextEncoder().encode('the whole shop '.repeat(2000));

const make = async (password = 'correct horse') => {
  const key = await newKey(password, 1000);
  return { key, file: await writeBackup(key, fields, data) };
};
const problem = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e as BackupError))?.problem;
/** The same file with another checksum at the end, as someone editing it on purpose would leave it. */
const rechecksum = async (file: Uint8Array) => {
  const body = file.slice(0, -32);
  return concat([body, new Uint8Array(await crypto.subtle.digest('SHA-256', body))]);
};

describe('the backup file', () => {
  it('uses at least 600,000 PBKDF2 rounds', () => expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(600_000));

  it('comes back the same with the right password, and every file has its own IV', async () => {
    const { key, file } = await make();
    const parsed = await readBackup(file);
    expect(parsed.header).toMatchObject({ shopName: 'Kedai Aina', hint: 'my cat', size: data.length });
    const again = await openKey('correct horse', keyInfoOf(parsed.header));
    expect(await decryptBackup(parsed, again)).toEqual(data);
    const second = await readBackup(await writeBackup(key, fields, data));
    expect(second.header.iv).not.toBe(parsed.header.iv);
    // Nothing of the shop is readable in the file.
    expect(new TextDecoder('latin1').decode(file)).not.toContain('the whole shop');
    expect(new TextDecoder('latin1').decode(file)).not.toContain('correct horse');
  });

  it('says a wrong password is wrong', async () => {
    const parsed = await readBackup((await make()).file);
    expect(await problem(openKey('wrong password', keyInfoOf(parsed.header)))).toBe('wrong-password');
  });

  it('refuses a damaged, cut-off or foreign file before any password', async () => {
    const { file } = await make();
    const bad = file.slice();
    bad[bad.length - 100]! ^= 1;
    expect(await problem(readBackup(bad))).toBe('damaged');
    expect(await problem(readBackup(file.slice(0, file.length - 500)))).toBe('damaged');
    expect(await problem(readBackup(file.slice(0, 20)))).toBe('damaged');
    expect(await problem(readBackup(new TextEncoder().encode('{"format":"tenzpos-tablet-backup"}')))).toBe('not-backup');
  });

  it('refuses a header that was edited, even with a matching checksum', async () => {
    const { key, file } = await make();
    const at = new TextDecoder('latin1').decode(file).indexOf('Kedai Aina');
    const edited = file.slice();
    edited.set(new TextEncoder().encode('Kedai Evil'), at);
    expect(await problem(readBackup(edited))).toBe('damaged');
    const parsed = await readBackup(await rechecksum(edited));
    expect(await problem(decryptBackup(parsed, key))).toBe('changed');
  });

  it('refuses a newer format and an absurd number of rounds', async () => {
    const { file } = await make();
    const n = readU32(file, 8);
    const header = JSON.parse(new TextDecoder().decode(file.subarray(12, 12 + n))) as Record<string, unknown>;
    const withHeader = async (patch: object) => {
      const json = new TextEncoder().encode(JSON.stringify({ ...header, ...patch }));
      return rechecksum(concat([file.subarray(0, 8), u32(json.length), json, file.subarray(12 + n)]));
    };
    expect(await problem(readBackup(await withHeader({ version: 2 })))).toBe('newer');
    expect(await problem(readBackup(await withHeader({ kdf: { name: 'PBKDF2-SHA256', iterations: 1e9, salt: 'aaaa' } })))).toBe('damaged');
  });

  it('compresses', async () => {
    const small = await gzip(data);
    expect(small.length).toBeLessThan(data.length / 10);
    expect(await gunzip(small)).toEqual(data);
  });

  it('wants a password of 8 or more, typed twice, and not repeated in the hint', () => {
    expect(passwordProblem('short', 'short', '')).toBeTruthy();
    expect(passwordProblem('longenough', 'longenougH', '')).toBeTruthy();
    expect(passwordProblem('longenough', 'longenough', 'it is LongEnough')).toMatch(/hint/);
    expect(passwordProblem('longenough', 'longenough', 'my cat')).toBeNull();
  });
});

const HOUR = 3600_000;
const now = new Date(2026, 11, 24, 18, 2);
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const base: Schedule = { now, lastSnapshotAt: ago(HOUR), lastAttemptAt: ago(HOUR), failed: false, lastShiftClosedAt: null, idleMs: 0, selling: false };

describe('when a backup runs', () => {
  it('runs after a shift closes', () => {
    expect(dueReason(base)).toBeNull();
    expect(dueReason({ ...base, lastShiftClosedAt: ago(60_000) })).toBe('shift');
    expect(dueReason({ ...base, lastShiftClosedAt: ago(2 * HOUR) })).toBeNull();
  });
  it('runs once a day when the tablet is idle', () => {
    const yesterday = { ...base, lastSnapshotAt: ago(24 * HOUR) };
    expect(dueReason({ ...yesterday, idleMs: IDLE_FOR - 1 })).toBeNull();
    expect(dueReason({ ...yesterday, idleMs: IDLE_FOR })).toBe('daily');
    expect(dueReason({ ...base, lastSnapshotAt: null, idleMs: IDLE_FOR })).toBe('daily');
    expect(dueReason({ ...base, idleMs: 60 * IDLE_FOR })).toBeNull();
  });
  it('never runs during a sale', () => {
    expect(dueReason({ ...base, lastSnapshotAt: null, idleMs: IDLE_FOR, lastShiftClosedAt: ago(1), selling: true })).toBeNull();
  });
  it('waits a while after a failure', () => {
    const failed = { ...base, lastShiftClosedAt: ago(1), failed: true };
    expect(dueReason({ ...failed, lastAttemptAt: ago(60_000) })).toBeNull();
    expect(dueReason({ ...failed, lastAttemptAt: ago(HOUR) })).toBe('shift');
  });
});

describe('the backup banner', () => {
  const day = 24 * HOUR;
  it('is yellow after 2 days and red after 7', () => {
    expect(health(now, ago(2 * day), ago(30 * day))).toBe('ok');
    expect(health(now, ago(2 * day + 1), ago(30 * day))).toBe('warn');
    expect(health(now, ago(7 * day), ago(30 * day))).toBe('warn');
    expect(health(now, ago(7 * day + 1), ago(30 * day))).toBe('urgent');
  });
  it('counts from the first day when there is no backup yet', () => {
    expect(health(now, null, ago(HOUR))).toBe('ok');
    expect(health(now, null, ago(3 * day))).toBe('warn');
    expect(health(now, null, ago(8 * day))).toBe('urgent');
  });
  it('says when in plain words', () => {
    expect(when(ago(0), now)).toBe('today 18:02');
    expect(when(ago(day), now)).toBe('yesterday 18:02');
    expect(when(ago(10 * day), now)).toBe('14 Dec 18:02');
  });
});

describe('throwing old copies away', () => {
  const file = (daysAgo: number, hour = 12, good = true): Stored => ({
    id: `${daysAgo}-${hour}${good ? '' : 'x'}`, createdAt: new Date(2026, 11, 24 - daysAgo, hour).toISOString(), good,
  });
  const kept = (all: Stored[]) => all.filter((f) => !prune(all).includes(f));

  it('keeps one a day for 14 days and one a week for 8 weeks', () => {
    const all = Array.from({ length: 100 }, (_, i) => [file(i, 9), file(i, 21)]).flat();
    const left = kept(all);
    expect(left.every((f) => f.id.endsWith('-21'))).toBe(true);
    const ages = left.map((f) => Number(f.id.split('-')[0]));
    expect(ages.filter((a) => a < 14)).toHaveLength(14);
    // 24 December 2026 is a Thursday: the 14 days reach into the third week, so five more weekly copies remain.
    expect(left).toHaveLength(14 + 5);
    expect(Math.max(...ages)).toBeLessThan(8 * 7);
  });
  it('never deletes the newest good copy, and keeps everything when none is good', () => {
    expect(prune([file(400)])).toEqual([]);
    expect(prune([file(1, 12, false), file(2, 12, false)])).toEqual([]);
    const left = kept([file(0, 12, false), file(3), file(5, 12, false)]);
    expect(left.map((f) => f.id)).toEqual(['0-12x', '3-12']);
  });
});
