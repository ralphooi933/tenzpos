import { formatDateDMY } from '../../domain/time';
import { ValidationError } from '../../counter/services/errors';
import { mytDayStart } from '../format';
import type { BoDeps } from '../deps';
import { loadSettings } from './settings';

export interface ReportRunRow {
  date: string;
  version: number;
  kind: string;
  status: 'sending' | 'sent' | 'incomplete' | 'failed';
  attempts: number;
  error: string | null;
  finishedAt: string | null;
  /** Resend only confirmed this send through its idempotency check; the owner should look in the inbox. */
  confirmedByRetry: boolean;
}

const NO_EMAILS = 'Save at least one report email first';

/** Sending needs saved addresses; checked before any Edge Function call. */
async function requireSavedEmails(deps: BoDeps): Promise<void> {
  const { report } = await loadSettings(deps);
  if (report.emails.length === 0) throw new ValidationError(NO_EMAILS);
}

/** Newest date first, then newest version. */
export async function loadReportRuns(deps: BoDeps, limit = 10): Promise<ReportRunRow[]> {
  const rows = await deps.gw.select('report_runs', {
    order: [
      { col: 'business_date', desc: true },
      { col: 'version', desc: true },
    ],
    limit,
  });
  return rows.map((r) => ({
    date: String(r.business_date),
    version: Number(r.version),
    kind: String(r.kind),
    status: r.status as ReportRunRow['status'],
    attempts: Number(r.attempts),
    error: r.error == null ? null : String(r.error),
    finishedAt: r.finished_at == null ? null : String(r.finished_at),
    confirmedByRetry: (r.provider_response as { note?: unknown } | null)?.note === 'confirmed by idempotency',
  }));
}

/**
 * Builds today's report so far and emails it to the saved addresses. Writes no delivery record.
 * `requestId` is a uuid made once per click: the function turns it into the email's idempotency key, so a
 * retried request for the same click can never send a second test email.
 */
export async function sendTestReport(deps: BoDeps, requestId: string): Promise<{ sentTo: number }> {
  await requireSavedEmails(deps);
  const reply = await deps.gw.invoke<{ sentTo: number }>('daily-report', { mode: 'test', requestId });
  return { sentTo: reply.sentTo };
}

export interface ResendOutcome {
  status: 'sent' | 'incomplete' | 'failed' | 'skipped';
  version?: number;
  reason?: string;
}

/**
 * Sends a new version of the report for a MYT date. The function answers 200 even when nothing went out
 * (already being sent, at the update limit, a failed send), so the caller must read the outcome.
 */
export async function resendReport(deps: BoDeps, date: string): Promise<ResendOutcome> {
  if (mytDayStart(date) === null) throw new ValidationError('That is not a real date');
  await requireSavedEmails(deps);
  const reply = await deps.gw.invoke<{ outcome?: Partial<ResendOutcome> }>('daily-report', { mode: 'resend', date });
  const status = reply?.outcome?.status;
  if (status !== 'sent' && status !== 'incomplete' && status !== 'failed' && status !== 'skipped') {
    throw new Error('The report function gave an unexpected answer');
  }
  return { status, version: reply.outcome!.version, reason: reply.outcome!.reason };
}

/** What to tell the owner. `ok` is true only when a report really went out. */
export function describeResend(date: string, o: ResendOutcome): { ok: boolean; message: string } {
  if (o.status === 'sent' && o.reason === 'confirmed by idempotency') {
    return { ok: true, message: 'Sent (confirmed on retry — check the inbox)' };
  }
  if (o.status === 'sent' || o.status === 'incomplete') return { ok: true, message: `Report for ${formatDateDMY(date)} sent again` };
  if (o.status === 'failed') return { ok: false, message: `Failed: ${o.reason ?? 'unknown reason'}` };
  if (o.reason === 'in progress') return { ok: false, message: 'Already being sent' };
  if (o.reason === 'version cap') return { ok: false, message: 'Limit of updates reached for this day' };
  return { ok: false, message: `Not sent: ${o.reason ?? 'unknown reason'}` };
}
