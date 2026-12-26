import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandler } from '../../supabase/functions/_shared/report/handler.ts';
import { RESEND_TIMEOUT_MS } from '../../supabase/functions/_shared/report/resend.ts';
import { MAX_SENDS_PER_RUN, RUN_BUDGET_MS, runScheduled } from '../../supabase/functions/_shared/report/run.ts';
import { deliveredRows, KEY, makeWorld } from './fakeRun.ts';

const T_2131 = '2026-11-27T13:31:00Z';
const OWNER = 'owner-alerts@example.test';
const isAlert = (subject: string) => subject.startsWith('Daily report: ');

function setup(over: { alertEmail?: string } = {}) {
  const w = makeWorld({ now: T_2131, alertEmail: 'alertEmail' in over ? over.alertEmail : OWNER });
  deliveredRows(w.world, '2026-11-14', '2026-11-26');
  const alerts = () => w.world.sends.filter((m) => isAlert(m.subject));
  const reports = () => w.world.sends.filter((m) => !isAlert(m.subject));
  return { ...w, alerts, reports };
}

describe('the failure alert sent by the function itself', () => {
  it('emails ALERT_EMAIL from REPORT_FROM when a report fails, saying which day and why', async () => {
    const { world, deps, alerts } = setup();
    world.emailQueue.push(503);
    await runScheduled(deps);
    expect(alerts()).toHaveLength(1);
    const a = alerts()[0]!;
    expect(a.to).toEqual([OWNER]);
    expect(a.from).toBe('Bakery <reports@example.com>');
    expect(a.subject).toBe('Daily report: a report could not be sent');
    expect(a.text).toContain('27/11/2026');
    expect(a.text).toContain('failed');
    expect(a.text).toContain('retries');
    expect(a.html).toContain('27/11/2026');
    expect(a.attachments).toHaveLength(0);
  });

  it('is throttled in the database: one an hour, then again once the hour is over', async () => {
    const { world, deps, alerts } = setup();
    // each run: the report fails (503); when an alert is allowed it goes out fine
    world.emailQueue.push(503, 'ok', 503, 503);
    await runScheduled(deps); // 21:31 failed -> alert
    world.clock = new Date('2026-11-27T13:46:00Z');
    await runScheduled(deps); // failed again, within the hour -> no second alert
    world.clock = new Date('2026-11-27T14:01:00Z');
    await runScheduled(deps); // failed again, 30 minutes on
    expect(alerts()).toHaveLength(1);
    world.clock = new Date('2026-11-27T14:32:00Z');
    world.emailQueue.push(503, 'ok');
    await runScheduled(deps); // an hour after the alert
    expect(alerts()).toHaveLength(2);
    expect(world.calls.filter((c) => c === 'report_alert_claim').length).toBeGreaterThanOrEqual(2);
  });

  it('uses an idempotency key per MYT hour', async () => {
    const { world, deps, alerts } = setup();
    world.emailQueue.push(503);
    await runScheduled(deps);
    expect(alerts()[0]!.idempotencyKey).toBe('daily-report-alert-shop-1-2026112721');
  });

  it('alerts when a day has been given up on', async () => {
    const { world, deps, alerts } = setup();
    world.rows = world.rows.filter((r) => r.date !== '2026-11-27');
    world.rows.push({ date: '2026-11-27', version: 1, kind: 'scheduled', status: 'failed', attempts: 5, hash: null, startedAt: 0, error: 'x', response: null });
    const out = await runScheduled(deps);
    expect(out).toMatchObject([{ date: '2026-11-27', status: 'skipped', reason: 'gave up' }]);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.text).toContain('gave up');
    expect(alerts()[0]!.text).toContain('Resend');
  });

  it('does not alert on success, on a run with nothing to do, or when another run holds the day', async () => {
    const ok = setup();
    await runScheduled(ok.deps);
    expect(ok.alerts()).toHaveLength(0);
    expect(ok.world.calls).not.toContain('report_alert_claim');

    const busy = setup();
    busy.world.rows.push({ date: '2026-11-27', version: 1, kind: 'scheduled', status: 'sending', attempts: 1, hash: null, startedAt: Date.parse(T_2131), error: null, response: null });
    await runScheduled(busy.deps);
    expect(busy.alerts()).toHaveLength(0);
  });

  it('sends nothing, and does not even claim the throttle, when ALERT_EMAIL is not set', async () => {
    const { world, deps, alerts } = setup({ alertEmail: '' });
    world.emailQueue.push(503);
    const out = await runScheduled(deps);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'failed' });
    expect(alerts()).toHaveLength(0);
    expect(world.calls).not.toContain('report_alert_claim');
  });

  it('a failing alert (or throttle) never changes the outcomes and never throws', async () => {
    const a = setup();
    a.world.emailQueue.push(503, 500); // the report fails, then the alert fails too
    const out = await runScheduled(a.deps);
    expect(out.find((o) => o.date === '2026-11-27')).toMatchObject({ status: 'failed' });
    expect(a.world.logs.some((l) => l.includes('alert could not be sent'))).toBe(true);

    const b = setup();
    const real = b.deps.rpc;
    b.deps.rpc = async (name, args) => {
      if (name === 'report_alert_claim') throw new Error('database unavailable');
      return real(name, args);
    };
    b.world.emailQueue.push(503);
    await expect(runScheduled(b.deps)).resolves.toMatchObject([{ status: 'failed' }]);
    expect(b.alerts()).toHaveLength(0);
  });

  it('escapes what it prints and never carries the API key', async () => {
    const { world, deps, alerts } = setup();
    deps.email = {
      send: async (m) => {
        if (isAlert(m.subject)) {
          world.sends.push({ ...m, attachments: [] });
          return { id: 'al_1' };
        }
        throw new Error(`boom <b>bold</b> ${KEY}`);
      },
    };
    await runScheduled(deps);
    const a = alerts()[0]!;
    expect(a.html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(a.html).not.toContain('<b>bold</b>');
    expect(JSON.stringify([a, world.logs])).not.toContain(KEY);
    expect(JSON.stringify([a, world.logs])).not.toContain('TEST_SENTINEL');
  });

  it('an owner pressing Resend or Test is told on screen: no alert email', async () => {
    const { world, deps, alerts } = setup();
    const handler = createHandler({ authorize: async () => 'owner', run: deps });
    world.emailQueue.push(503);
    const res = await handler(new Request('https://example.test/f', { method: 'POST', body: JSON.stringify({ mode: 'resend', date: '2026-11-27' }) }));
    expect(res.status).toBe(200);
    expect(alerts()).toHaveLength(0);
  });

  it('when the whole scheduled run throws (settings unreadable), the handler alerts and still answers 500', async () => {
    const { world, deps, alerts } = setup();
    deps.getSettings = async () => {
      throw new Error(`db down ${KEY}`);
    };
    const handler = createHandler({ authorize: async () => 'cron', run: deps });
    const res = await handler(new Request('https://example.test/f', { method: 'POST', body: '{"mode":"scheduled"}' }));
    expect(res.status).toBe(500);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.text).not.toContain(KEY);
    expect(world.sends.filter((m) => !isAlert(m.subject))).toHaveLength(0);
  });
});

describe('timeouts are consistent', () => {
  it('the function budget covers the most a run can spend: every send, plus one alert', () => {
    expect((MAX_SENDS_PER_RUN + 1) * RESEND_TIMEOUT_MS).toBeLessThanOrEqual(RUN_BUDGET_MS);
  });

  it('pg_net waits exactly that budget (the schedule migration)', () => {
    const sql = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261126000200_daily_report_schedule.sql'), 'utf8');
    expect(sql).toContain(`timeout_milliseconds := ${RUN_BUDGET_MS}`);
  });

describe('a failed alert does not use up the hour', () => {
  it('releases the throttle when the alert email fails, so the next failure alerts again', async () => {
    const { world, deps, alerts } = setup();
    world.emailQueue.push(503, 500); // the report fails, then the alert send fails
    await runScheduled(deps);
    expect(alerts()).toHaveLength(1);
    expect(world.calls).toContain('report_alert_release');
    world.clock = new Date('2026-11-27T13:46:00Z'); // 15 minutes on, well inside the hour
    world.emailQueue.push(503, 'ok');
    await runScheduled(deps);
    expect(alerts()).toHaveLength(2); // the second attempt was allowed, and went out
    world.clock = new Date('2026-11-27T14:01:00Z');
    world.emailQueue.push(503);
    await runScheduled(deps);
    expect(alerts()).toHaveLength(2); // now the hour counts from the alert that was delivered
  });

  it('does not release when the alert was delivered', async () => {
    const { world, deps } = setup();
    world.emailQueue.push(503);
    await runScheduled(deps);
    expect(world.calls).not.toContain('report_alert_release');
  });

  it('a failing release never throws', async () => {
    const { world, deps } = setup();
    const real = deps.rpc;
    deps.rpc = async (name, args) => {
      if (name === 'report_alert_release') throw new Error('database unavailable');
      return real(name, args);
    };
    world.emailQueue.push(503, 500);
    await expect(runScheduled(deps)).resolves.toMatchObject([{ status: 'failed' }]);
  });
});
});
