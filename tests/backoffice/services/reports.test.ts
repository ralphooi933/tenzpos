import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { describeResend, loadReportRuns, resendReport, sendTestReport } from '../../../src/backoffice/services/reports';
import type { BoDeps } from '../../../src/backoffice/deps';
import type { Gateway } from '../../../src/backoffice/data/gateway';
import { ValidationError } from '../../../src/counter/services/errors';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

interface Call { name: string; body: unknown }
const REQ = '3f2b8c1e-9d4a-4e6b-8a7c-1d2e3f4a5b6c';

/** The owner's deps, with `invoke` replaced by a recording stub that answers `reply`. */
function withInvoke(deps: BoDeps, reply: unknown = { sentTo: 2 }) {
  const calls: Call[] = [];
  const gw: Gateway = {
    ...deps.gw,
    invoke: async <T>(name: string, body: unknown): Promise<T> => {
      calls.push({ name, body });
      return reply as T;
    },
  };
  return { deps: { ...deps, gw }, calls };
}

describe('reports service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const saveEmails = (emails: string[]) =>
    db.query(
      `insert into report_settings (id, emails, send_time) values ('report', $1::text[], '21:30')
       on conflict (shop_id) do update set emails = excluded.emails`,
      [emails],
    );

  it('sendTestReport with no saved emails throws and makes no call', async () => {
    await saveEmails([]);
    const { deps: d, calls } = withInvoke(deps);
    await expect(sendTestReport(d, REQ)).rejects.toThrow(ValidationError);
    await expect(sendTestReport(d, REQ)).rejects.toThrow('Save at least one report email first');
    expect(calls).toEqual([]);
  });

  it('sendTestReport invokes daily-report in test mode once, with a per-click requestId, and returns sentTo', async () => {
    await saveEmails(['owner@example.com', 'wife@example.com']);
    const { deps: d, calls } = withInvoke(deps, { sentTo: 2 });
    await expect(sendTestReport(d, REQ)).resolves.toEqual({ sentTo: 2 });
    expect(calls).toEqual([{ name: 'daily-report', body: { mode: 'test', requestId: REQ } }]);
  });

  it('resendReport rejects a date that is not a real MYT day', async () => {
    await saveEmails(['owner@example.com']);
    const { deps: d, calls } = withInvoke(deps);
    await expect(resendReport(d, '2026-02-30')).rejects.toThrow(ValidationError);
    expect(calls).toEqual([]);
  });

  it('resendReport with no saved emails throws and makes no call', async () => {
    await saveEmails([]);
    const { deps: d, calls } = withInvoke(deps);
    await expect(resendReport(d, '2026-11-25')).rejects.toThrow('Save at least one report email first');
    expect(calls).toEqual([]);
  });

  it('resendReport invokes daily-report in resend mode with the date', async () => {
    await saveEmails(['owner@example.com']);
    const { deps: d, calls } = withInvoke(deps, { outcome: { date: '2026-11-25', status: 'sent', version: 2 } });
    await expect(resendReport(d, '2026-11-25')).resolves.toEqual({ status: 'sent', version: 2, reason: undefined });
    expect(calls).toEqual([{ name: 'daily-report', body: { mode: 'resend', date: '2026-11-25' } }]);
  });

  it('resendReport returns a skipped outcome as is, and rejects an answer with no outcome', async () => {
    await saveEmails(['owner@example.com']);
    const skipped = withInvoke(deps, { outcome: { date: '2026-11-25', status: 'skipped', reason: 'in progress' } });
    await expect(resendReport(skipped.deps, '2026-11-25')).resolves.toMatchObject({ status: 'skipped', reason: 'in progress' });
    const none = withInvoke(deps, {});
    await expect(resendReport(none.deps, '2026-11-25')).rejects.toThrow('unexpected answer');
  });

  it('describeResend says sent only when a report really went out', () => {
    const d = '2026-11-25';
    expect(describeResend(d, { status: 'sent' })).toEqual({ ok: true, message: 'Report for 25/11/2026 sent again' });
    expect(describeResend(d, { status: 'incomplete' }).ok).toBe(true);
    expect(describeResend(d, { status: 'skipped', reason: 'in progress' })).toEqual({ ok: false, message: 'Already being sent' });
    expect(describeResend(d, { status: 'skipped', reason: 'version cap' })).toEqual({ ok: false, message: 'Limit of updates reached for this day' });
    expect(describeResend(d, { status: 'failed', reason: 'Resend 503' })).toEqual({ ok: false, message: 'Failed: Resend 503' });
    expect(describeResend(d, { status: 'skipped', reason: 'gave up' }).ok).toBe(false);
  });

  it('loadReportRuns marks a run that Resend only confirmed through its idempotency check', async () => {
    await db.query(`
      insert into report_runs (business_date, version, kind, status, attempts, error, finished_at, provider_response) values
        ('2026-11-24', 1, 'scheduled', 'sent', 1, null, '2026-11-24T13:30:00Z', '{"id":"em_1"}'),
        ('2026-11-25', 1, 'scheduled', 'sent', 2, null, '2026-11-25T13:30:00Z', '{"id":null,"note":"confirmed by idempotency"}')`);
    const runs = await loadReportRuns(deps);
    expect(runs.map((r) => [r.date, r.confirmedByRetry])).toEqual([['2026-11-25', true], ['2026-11-24', false]]);
  });

  it('describeResend says a retry-confirmed send is not proven', () => {
    expect(describeResend('2026-11-25', { status: 'sent', reason: 'confirmed by idempotency' })).toEqual({
      ok: true,
      message: 'Sent (confirmed on retry — check the inbox)',
    });
  });

  it('loadReportRuns returns rows newest date then newest version first, in camelCase', async () => {
    await db.query(`
      insert into report_runs (business_date, version, kind, status, attempts, error, finished_at) values
        ('2026-11-24', 1, 'scheduled', 'sent', 1, null, '2026-11-24T13:30:05Z'),
        ('2026-11-25', 1, 'scheduled', 'failed', 5, 'Resend 503', null),
        ('2026-11-25', 2, 'updated', 'sent', 1, null, '2026-11-25T14:00:00Z')`);
    const runs = await loadReportRuns(deps);
    expect(runs.map((r) => [r.date, r.version])).toEqual([
      ['2026-11-25', 2],
      ['2026-11-25', 1],
      ['2026-11-24', 1],
    ]);
    expect(runs[1]).toEqual({
      date: '2026-11-25',
      version: 1,
      kind: 'scheduled',
      status: 'failed',
      attempts: 5,
      error: 'Resend 503',
      finishedAt: null,
      confirmedByRetry: false,
    });
  });

  it('loadReportRuns honours the limit, default 10', async () => {
    const values = Array.from({ length: 12 }, (_, i) => {
      const day = String(i + 1).padStart(2, '0');
      return `('2026-11-${day}', 1, 'scheduled', 'sent', 1)`;
    }).join(', ');
    await db.query(`insert into report_runs (business_date, version, kind, status, attempts) values ${values}`);
    expect(await loadReportRuns(deps)).toHaveLength(10);
    expect(await loadReportRuns(deps, 3)).toHaveLength(3);
  });
});
