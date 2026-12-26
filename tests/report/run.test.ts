import { describe, expect, it } from 'vitest';
import { fingerprint } from '../../supabase/functions/_shared/report/build.ts';
import { attachmentName } from '../../supabase/functions/_shared/report/excel.ts';
import { runResend, runScheduled, runTest } from '../../supabase/functions/_shared/report/run.ts';
import { deliveredRows, KEY, makeWorld } from './fakeRun.ts';
import { warningsDay } from './fixture.ts';

const T_2129 = '2026-11-27T13:29:00Z'; // 21:29 MYT
const T_2131 = '2026-11-27T13:31:00Z'; // 21:31 MYT
const T_0005 = '2026-11-27T16:05:00Z'; // 00:05 MYT on 28 Nov

type World = ReturnType<typeof makeWorld>['world'];
/** Marks the days up to `upto` as delivered so a test only exercises the days it is about. */
const quiet = (w: World, upto: string): void => deliveredRows(w, '2026-11-14', upto);
const rowsOf = (w: World, date: string) => w.rows.filter((r) => r.date === date);
const sentDates = (w: World): string[] => w.sends.map((m) => /(\d{2})\/(\d{2})\/(\d{4})/.exec(m.subject)!.slice(1).reverse().join('-'));
const failedRow = (date: string) => ({
  date, version: 1, kind: 'scheduled', status: 'failed' as const, attempts: 1, hash: null, startedAt: 0, error: 'x', response: null,
});
const REQ = '3f2b8c1e-9d4a-4e6b-8a7c-1d2e3f4a5b6c';

describe('runScheduled', () => {
  it('sends nothing before the send time', async () => {
    const { world, deps } = makeWorld({ now: T_2129 });
    quiet(world, '2026-11-26');
    const out = await runScheduled(deps);
    expect(world.sends).toHaveLength(0);
    expect(rowsOf(world, '2026-11-27')).toHaveLength(0);
    expect(out).toEqual([]);
  });

  it('sends one report to exactly the saved recipients once due', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    const out = await runScheduled(deps);
    expect(world.sends).toHaveLength(1);
    const m = world.sends[0]!;
    expect(m.to).toEqual(['owner@example.com', 'partner@example.com']);
    expect(m.subject).toBe('Daily report 27/11/2026 - Test Bakery');
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]!.filename).toBe(attachmentName('2026-11-27'));
    expect(m.idempotencyKey).toBe('daily-report-shop-1-2026-11-27-v1');
    expect(rowsOf(world, '2026-11-27')).toMatchObject([{ date: '2026-11-27', version: 1, status: 'sent', kind: 'scheduled' }]);
    expect(rowsOf(world, '2026-11-27')[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'sent', version: 1 });
  });

  it('with no recipients it does nothing and records nothing', async () => {
    const { world, deps } = makeWorld({ now: T_2131, emails: [] });
    expect(await runScheduled(deps)).toEqual([]);
    expect(world.calls).toEqual([]);
    expect(world.sends).toHaveLength(0);
  });

  it('two overlapping runs send exactly once', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await Promise.all([runScheduled(deps), runScheduled(deps), runScheduled(deps)]);
    expect(world.sends).toHaveLength(1);
    expect(rowsOf(world, '2026-11-27')).toHaveLength(1);
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('sent');
  });

  it('a Resend 503 fails the row, and the next run resends with the same idempotency key', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.emailQueue.push(503);
    const first = await runScheduled(deps);
    expect(first.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'failed' });
    expect(rowsOf(world, '2026-11-27')[0]).toMatchObject({ status: 'failed', attempts: 1 });
    expect(rowsOf(world, '2026-11-27')[0]!.error).toContain('503');

    world.clock = new Date('2026-11-27T13:46:00Z');
    const second = await runScheduled(deps);
    expect(second.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'sent' });
    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.idempotencyKey).toBe(world.sends[0]!.idempotencyKey);
    expect(rowsOf(world, '2026-11-27')[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('when Resend succeeds but report_finish throws, the row is reclaimable and the retry reuses the key', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.failFinishOnce = true;
    const first = await runScheduled(deps);
    expect(first.find((o) => o.date === '2026-11-27')?.status).toBe('failed');
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('sending');
    expect(world.sends).toHaveLength(1);

    // Still inside the stale window: another run must not send a second copy.
    world.clock = new Date('2026-11-27T13:35:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);

    // After 10 minutes the silent row counts as crashed and is reclaimed.
    world.clock = new Date('2026-11-27T13:45:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.idempotencyKey).toBe(world.sends[0]!.idempotencyKey);
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('sent');
    expect(world.idem.size).toBe(1); // Resend saw one key: one email
  });

  it('a crash between the send and the record, then a retry whose body differs (409), still ends as sent', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.failFinishOnce = true;
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('sending');

    // By the retry a late sale has changed the report, so Resend sees the same key with another payload.
    const changed = world.snapshotFor('2026-11-27');
    changed.summary = { ...changed.summary, salesSen: changed.summary.salesSen + 500 };
    world.snapshots.set('2026-11-27', changed);
    world.clock = new Date('2026-11-27T13:45:00Z');
    const out = await runScheduled(deps);

    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.idempotencyKey).toBe(world.sends[0]!.idempotencyKey);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'sent' });
    const row = rowsOf(world, '2026-11-27')[0]!;
    expect(row.status).toBe('sent');
    expect(row.response).toEqual({ id: null, note: 'confirmed by idempotency' });
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'sent', reason: 'confirmed by idempotency' });
    expect(row.error).toBeNull();
  });

  it('a 409 that says another request is still in flight is not treated as delivered', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.emailQueue.push('concurrent');
    const out = await runScheduled(deps);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'failed' });
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('failed');
  });

  it('after delivery an unchanged snapshot sends nothing and a changed one sends one Updated report', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);

    world.clock = new Date('2026-11-27T13:46:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);

    const changed = world.snapshotFor('2026-11-27');
    changed.summary = { ...changed.summary, salesSen: changed.summary.salesSen + 500 };
    world.snapshots.set('2026-11-27', changed);
    world.clock = new Date('2026-11-27T14:01:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.subject).toBe('Updated report 27/11/2026 - Test Bakery');
    expect(world.sends[1]!.idempotencyKey).toBe('daily-report-shop-1-2026-11-27-v2');
    expect(rowsOf(world, '2026-11-27').map((r) => [r.version, r.status])).toEqual([[1, 'sent'], [2, 'sent']]);

    world.clock = new Date('2026-11-27T14:16:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);
  });

  it('a heartbeat alone (new device time) does not trigger an Updated report', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    const s = world.snapshotFor('2026-11-27');
    s.devices = s.devices.map((d) => ({ ...d, reportedAt: '2026-11-27T13:44:00.000Z' }));
    s.generatedAt = '2026-11-27T13:46:00.000Z';
    world.snapshots.set('2026-11-27', s);
    world.clock = new Date('2026-11-27T13:46:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);
  });

  it('retries a failed yesterday at 00:05 MYT', async () => {
    const a = makeWorld({ now: T_0005 });
    quiet(a.world, '2026-11-26');
    a.world.rows.push(failedRow('2026-11-27'));
    const out = await runScheduled(a.deps);
    expect(a.world.sends).toHaveLength(1);
    expect(a.world.sends[0]!.subject).toContain('27/11/2026');
    // The fixture's tablet last synced 2h45m earlier, so the late report is delivered as incomplete.
    expect(out.find((o) => o.date === '2026-11-27')?.status).toBe('incomplete');
    expect(a.world.rows.find((r) => r.date === '2026-11-28')).toBeUndefined();
  });

  it('reports incomplete when the report carries a warning', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.snapshots.set('2026-11-27', warningsDay);
    const out = await runScheduled(deps);
    expect(out.find((o) => o.date === '2026-11-27')?.status).toBe('incomplete');
    expect(rowsOf(world, '2026-11-27')[0]!.status).toBe('incomplete');
  });

  it('a throw while building fails the row and the run continues with the next date', async () => {
    const { world, deps } = makeWorld({ now: T_0005 });
    quiet(world, '2026-11-25');
    world.rows.push(failedRow('2026-11-26'), failedRow('2026-11-27'));
    world.snapshots.set('2026-11-26', { not: 'a snapshot' } as never);
    const out = await runScheduled(deps);
    expect(out[0]).toMatchObject({ date: '2026-11-26', status: 'failed' });
    expect(out[0]!.reason).toMatch(/Bad report snapshot/);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ date: '2026-11-27' });
    expect(rowsOf(world, '2026-11-26')[0]).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('never leaks the API key into logs or outcomes', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    world.emailQueue.push(503);
    const out = await runScheduled(deps);
    world.emailQueue.push(401);
    world.clock = new Date('2026-11-27T13:50:00Z');
    out.push(...(await runScheduled(deps)));
    const everything = JSON.stringify([out, world.logs, world.rows]);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain('TEST_SENTINEL');
  });

  it('redacts a key even from an unexpected error', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    deps.email = { send: async () => { throw new Error(`boom ${KEY}`); } };
    const out = await runScheduled(deps);
    expect(JSON.stringify([out, world.logs, world.rows])).not.toContain(KEY);
  });
});

describe('runScheduled: catch-up', () => {
  it('a 3-day outage sends 3 reports, oldest first, each under its own key', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-24'); // 25, 26 and 27 were never sent
    const out = await runScheduled(deps);
    expect(sentDates(world)).toEqual(['2026-11-25', '2026-11-26', '2026-11-27']);
    expect(world.sends.map((m) => m.idempotencyKey)).toEqual([
      'daily-report-shop-1-2026-11-25-v1', 'daily-report-shop-1-2026-11-26-v1', 'daily-report-shop-1-2026-11-27-v1',
    ]);
    expect(out.map((o) => o.date)).toEqual(['2026-11-25', '2026-11-26', '2026-11-27']);
  });

  it('sends at most 3 per run, and the rest follow on the next runs, never a day older than 7', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    deliveredRows(world, '2026-11-19', '2026-11-19'); // reporting began before the outage
    await runScheduled(deps);
    expect(sentDates(world)).toEqual(['2026-11-21', '2026-11-22', '2026-11-23']);
    world.clock = new Date('2026-11-27T13:46:00Z');
    await runScheduled(deps);
    expect(sentDates(world).slice(3)).toEqual(['2026-11-24', '2026-11-25', '2026-11-26']);
    world.clock = new Date('2026-11-27T14:01:00Z');
    await runScheduled(deps);
    expect(sentDates(world).slice(6)).toEqual(['2026-11-27']);
    world.clock = new Date('2026-11-27T14:16:00Z');
    await runScheduled(deps);
    expect(sentDates(world)).toHaveLength(7);
    expect(sentDates(world)).not.toContain('2026-11-20');
    expect(rowsOf(world, '2026-11-20')).toHaveLength(0);
  });

  it('a 23:50 send time is sent by the 00:00 run', async () => {
    const before = makeWorld({ now: '2026-11-27T15:49:00Z', sendTime: '23:50' }); // 23:49 MYT
    quiet(before.world, '2026-11-26');
    await runScheduled(before.deps);
    expect(before.world.sends).toHaveLength(0);

    const { world, deps } = makeWorld({ now: '2026-11-27T16:00:00Z', sendTime: '23:50' }); // 00:00 MYT on the 28th
    quiet(world, '2026-11-26');
    const out = await runScheduled(deps);
    expect(sentDates(world)).toEqual(['2026-11-27']);
    expect(out).toMatchObject([{ date: '2026-11-27', status: expect.stringMatching(/sent|incomplete/) }]);
  });

  it('a run that failed before it could claim loses nothing: the next run still sends the day', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    const real = deps.rpc;
    deps.rpc = async (name, args) => {
      if (name === 'report_claim') throw new Error('database unavailable');
      return real(name, args);
    };
    const out = await runScheduled(deps);
    expect(out.every((o) => o.status === 'failed')).toBe(true);
    expect(world.sends).toHaveLength(0);
    deps.rpc = real;
    world.clock = new Date('2026-11-27T13:46:00Z');
    await runScheduled(deps);
    expect(sentDates(world)).toEqual(['2026-11-27']);
  });

  it('re-checks yesterday for an updated report only until 06:00 MYT', async () => {
    const { world, deps } = makeWorld({ now: '2026-11-27T13:31:00Z' });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);

    const bump = (n: number) => {
      const s = world.snapshotFor('2026-11-27');
      s.summary = { ...s.summary, salesSen: s.summary.salesSen + n };
      world.snapshots.set('2026-11-27', s);
    };
    bump(500);
    world.clock = new Date('2026-11-27T21:59:00Z'); // 05:59 MYT on the 28th
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.subject).toContain('Updated report 27/11/2026');

    bump(700);
    world.clock = new Date('2026-11-27T22:00:00Z'); // 06:00 MYT
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);
  });
});

describe('runScheduled: failed and silent updated rows (R7)', () => {
  const bump = (world: World, n: number) => {
    const s = world.snapshotFor('2026-11-27');
    s.summary = { ...s.summary, salesSen: s.summary.salesSen + n };
    world.snapshots.set('2026-11-27', s);
  };

  it('a failed updated row is picked up by the next run, same version and key', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    bump(world, 500);
    world.emailQueue.push(503);
    world.clock = new Date('2026-11-27T14:01:00Z');
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27').map((r) => [r.version, r.status])).toEqual([[1, 'sent'], [2, 'failed']]);

    world.clock = new Date('2026-11-27T14:16:00Z');
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27').map((r) => [r.version, r.status, r.attempts])).toEqual([[1, 'sent', 1], [2, 'sent', 2]]);
    expect(world.sends[2]!.idempotencyKey).toBe('daily-report-shop-1-2026-11-27-v2');
    expect(world.sends[1]!.idempotencyKey).toBe(world.sends[2]!.idempotencyKey);
  });

  it('a silent (crashed) updated row is reclaimed after the stale window', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    bump(world, 500);
    world.failFinishOnce = true;
    world.clock = new Date('2026-11-27T14:01:00Z');
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27')[1]!.status).toBe('sending');

    world.clock = new Date('2026-11-27T14:05:00Z');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(2);

    world.clock = new Date('2026-11-27T14:20:00Z');
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27').map((r) => [r.version, r.status])).toEqual([[1, 'sent'], [2, 'sent']]);
    expect(world.idem.size).toBe(2); // two keys: the original report and its one update
  });

  it('a failed resend row is reclaimed by the next resend instead of stacking a new version', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    world.emailQueue.push(503);
    expect(await runResend(deps, '2026-11-27')).toMatchObject({ status: 'failed', version: 2 });
    expect(await runResend(deps, '2026-11-27')).toMatchObject({ status: 'sent', version: 2 });
    expect(rowsOf(world, '2026-11-27').map((r) => [r.version, r.status, r.attempts])).toEqual([[1, 'sent', 1], [2, 'sent', 2]]);
  });
});

describe('runTest', () => {
  it('sends a [TEST] report to the recipients without claiming or finishing', async () => {
    const { world, deps } = makeWorld({ now: T_2129 });
    const out = await runTest(deps, REQ);
    expect(out).toEqual({ sentTo: 2 });
    expect(world.sends).toHaveLength(1);
    expect(world.sends[0]!.subject).toBe('[TEST] Daily report 27/11/2026 - Test Bakery');
    expect(world.calls).toEqual(['report_test_claim', 'report_snapshot']);
    expect(world.rows).toHaveLength(0);
  });

  it('uses the request id as the idempotency key, so a retry of the same click carries the same key', async () => {
    const { world, deps } = makeWorld({ now: T_2129 });
    await runTest(deps, REQ);
    world.clock = new Date('2026-11-27T13:29:40Z');
    await runTest(deps, REQ);
    expect(world.sends.map((m) => m.idempotencyKey)).toEqual([`daily-report-test-shop-1-${REQ}`, `daily-report-test-shop-1-${REQ}`]);
    expect(world.idem.size).toBe(1);
    await runTest(deps, '11111111-2222-4333-8444-555555555555');
    expect(world.sends[2]!.idempotencyKey).toBe('daily-report-test-shop-1-11111111-2222-4333-8444-555555555555');
  });

  it('a retry whose body changed in between (409) is reported as sent, not as a failure', async () => {
    const { world, deps } = makeWorld({ now: T_2129 });
    await runTest(deps, REQ);
    const s = world.snapshotFor('2026-11-27');
    s.summary = { ...s.summary, salesSen: s.summary.salesSen + 100 };
    world.snapshots.set('2026-11-27', s);
    expect(await runTest(deps, REQ)).toEqual({ sentTo: 2 });
  });

  it('refuses a missing or malformed request id', async () => {
    const { world, deps } = makeWorld({ now: T_2129 });
    await expect(runTest(deps, undefined as never)).rejects.toThrow(/rejected: bad request id/);
    await expect(runTest(deps, 'abc')).rejects.toThrow(/rejected: bad request id/);
    await expect(runTest(deps, `${REQ}/../x`)).rejects.toThrow(/rejected: bad request id/);
    expect(world.sends).toHaveLength(0);
  });

  it('refuses when there are no recipients', async () => {
    const { world, deps } = makeWorld({ now: T_2129, emails: [] });
    await expect(runTest(deps, REQ)).rejects.toThrow(/rejected: no recipients/);
    expect(world.sends).toHaveLength(0);
  });
});

describe('runResend', () => {
  it('rejects a date outside the last 30 days, or in the future, or malformed', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    await expect(runResend(deps, '2026-10-20')).rejects.toThrow('rejected: date out of range');
    await expect(runResend(deps, '2026-11-28')).rejects.toThrow('rejected: date out of range');
    await expect(runResend(deps, '2026-02-30')).rejects.toThrow('rejected: date out of range');
    expect(world.sends).toHaveLength(0);
    expect(world.calls).toEqual([]);
  });

  it('claims a new version and sends it', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    const out = await runResend(deps, '2026-11-27');
    expect(out).toMatchObject({ date: '2026-11-27', status: 'sent', version: 2 });
    expect(rowsOf(world, '2026-11-27').map((r) => r.kind)).toEqual(['scheduled', 'resend']);
    expect(world.sends[1]!.idempotencyKey).toBe('daily-report-shop-1-2026-11-27-v2');
    expect(await fingerprint(world.snapshotFor('2026-11-27'))).toBe(rowsOf(world, '2026-11-27')[1]!.hash);
  });

  it('skips when a send is already in progress', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    world.rows.push({ date: '2026-11-20', version: 1, kind: 'scheduled', status: 'sending', attempts: 1, hash: null, startedAt: Date.parse(T_2131), error: null, response: null });
    expect(await runResend(deps, '2026-11-20')).toMatchObject({ status: 'skipped', reason: 'in progress' });
    expect(world.sends).toHaveLength(0);
  });

  describe('catch-up never reaches back before reporting began', () => {
    const NOW_26 = '2026-11-26T13:31:00Z'; // 21:31 MYT on the 26th
    const datesSent = (sends: Array<{ subject: string }>) => sends.map((m) => /(\d{2})\/(\d{2})\/(\d{4})/.exec(m.subject)!.slice(1).reverse().join('-'));

    it('an empty report_runs sends exactly one report: the most recent due day', async () => {
      const { world, deps } = makeWorld({ now: NOW_26 });
      await runScheduled(deps);
      expect(datesSent(world.sends)).toEqual(['2026-11-26']);
      expect(world.rows.map((r) => r.date)).toEqual(['2026-11-26']);
    });

    it('before the send time the single report is for yesterday', async () => {
      const { world, deps } = makeWorld({ now: '2026-11-26T10:00:00Z' }); // 18:00 MYT
      await runScheduled(deps);
      expect(datesSent(world.sends)).toEqual(['2026-11-25']);
    });

    it('after day D was delivered, a 3-day outage still catches up all 3 days, oldest first', async () => {
      const { world, deps } = makeWorld({ now: NOW_26 });
      deliveredRows(world, '2026-11-20', '2026-11-23');
      await runScheduled(deps);
      expect(datesSent(world.sends)).toEqual(['2026-11-24', '2026-11-25', '2026-11-26']);
    });

    it('never claims a date before the first run', async () => {
      const { world, deps } = makeWorld({ now: NOW_26 });
      deliveredRows(world, '2026-11-25', '2026-11-25');
      await runScheduled(deps);
      expect(datesSent(world.sends)).toEqual(['2026-11-26']);
      expect(world.rows.every((r) => r.date >= '2026-11-25')).toBe(true);
    });
  });
});

describe('Drive delivery', () => {
  it('uses Drive instead of Resend when configured, and records the row as sent', async () => {
    const { world, deps } = makeWorld({ now: T_2131, drive: true });
    quiet(world, '2026-11-26');
    const out = await runScheduled(deps);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'sent', version: 1 });
    expect(world.uploads).toEqual(['Test Bakery sales 2026-11-27.xlsx']);
    expect(world.sends).toHaveLength(0);
    expect(rowsOf(world, '2026-11-27')[0]).toMatchObject({ status: 'sent', response: { id: 'F1' } });
  });

  it('an update overwrites the same file name', async () => {
    const { world, deps } = makeWorld({ now: T_2131, drive: true });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    const snap = world.snapshotFor('2026-11-27');
    world.snapshots.set('2026-11-27', { ...snap, summary: { ...snap.summary, salesSen: snap.summary.salesSen + 500 } });
    await runScheduled(deps);
    expect(world.uploads).toEqual(['Test Bakery sales 2026-11-27.xlsx', 'Test Bakery sales 2026-11-27.xlsx']);
    expect(world.sends).toHaveLength(0);
  });

  it('a failed upload fails the row and the next run retries it', async () => {
    const { world, deps } = makeWorld({ now: T_2131, drive: true });
    quiet(world, '2026-11-26');
    world.failDrive = true;
    const out = await runScheduled(deps);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'failed' });
    world.failDrive = false;
    await runScheduled(deps);
    expect(rowsOf(world, '2026-11-27')[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('without Drive, Resend is still used', async () => {
    const { world, deps } = makeWorld({ now: T_2131 });
    quiet(world, '2026-11-26');
    await runScheduled(deps);
    expect(world.sends).toHaveLength(1);
    expect(world.uploads).toEqual([]);
  });

  it('resend and the owner test go to Drive too, named for their kind', async () => {
    const { world, deps } = makeWorld({ now: T_2131, drive: true, emails: [] });
    await runResend(deps, '2026-11-26');
    await runTest(deps, REQ);
    expect(world.uploads).toEqual(['Test Bakery sales 2026-11-26.xlsx', 'Test Bakery sales 2026-11-27 (so far 21.31).xlsx']);
    expect(world.sends).toHaveLength(0);
  });
});
