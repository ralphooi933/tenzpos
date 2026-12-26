// The failure alert the Edge Function sends to the owner itself (ALERT_EMAIL), so there is no second
// service to keep alive. At most one an hour for each shop: the throttle is a row in report_alerts, claimed through
// report_alert_claim, so overlapping runs agree. Sending an alert never throws and never changes what
// the run reports.
import { formatDateDMY, toMyt } from '../../../../src/domain/time.ts';
import { escapeHtml } from './render.ts';
import { redact } from './resend.ts';
import type { RunDeps, RunOutcome } from './run.ts';

type AlertDeps = Pick<RunDeps, 'now' | 'from' | 'alertEmail' | 'rpc' | 'email' | 'log' | 'shopId' | 'shopName'>;

const NL = String.fromCharCode(10);
const MAX_LINES = 8;
const MAX_LINE_CHARS = 300;

/** The outcomes worth an alert: a failed day, or one the system has given up on. */
export function problemsIn(outcomes: RunOutcome[]): string[] {
  return outcomes
    .filter((o) => o.status === 'failed' || (o.status === 'skipped' && o.reason === 'gave up'))
    .map((o) =>
      o.status === 'failed'
        ? `${formatDateDMY(o.date)}: failed${o.reason ? ` (${o.reason})` : ''}`
        : `${formatDateDMY(o.date)}: gave up after repeated failures`,
    );
}

function hourKey(now: Date): string {
  const myt = toMyt(now);
  return `${myt.dateISO.replace(/-/g, '')}${String(Math.floor(myt.minutes / 60)).padStart(2, '0')}`;
}

/**
 * Emails `problems` (one line each) to ALERT_EMAIL unless one went out in the last hour. Does nothing
 * when ALERT_EMAIL is unset or `problems` is empty.
 */
export async function sendAlert(d: AlertDeps, problems: string[]): Promise<void> {
  if (!d.alertEmail || problems.length === 0) return;
  try {
    const claimedAt = d.now().toISOString();
    const ok = await d.rpc('report_alert_claim', { p_now: claimedAt });
    if (ok !== true) return;
    const lines = problems.slice(0, MAX_LINES).map((p) => redact(p).slice(0, MAX_LINE_CHARS));
    const more = problems.length > MAX_LINES ? `…and ${problems.length - MAX_LINES} more` : '';
    const shop = `Shop: ${(await d.shopName?.().catch(() => null)) ?? ''} (${d.shopId})`;
    const advice =
      'The next run (every 15 minutes) retries by itself. A day marked "gave up" is not retried: open Settings, ' +
      'find it under Report delivery and press Resend. If this keeps arriving, check the daily-report function logs in Supabase.';
    try {
      await d.email.send({
        from: d.from,
        to: [d.alertEmail],
        subject: 'Daily report: a report could not be sent',
        text: `The daily report could not be sent.${NL}${shop}${NL}${NL}${lines.map((l) => `- ${l}`).join(NL)}${more ? `${NL}${more}` : ''}${NL}${NL}${advice}`,
        html:
          `<p>The daily report could not be sent.</p><p>${escapeHtml(shop)}</p><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` +
          `${more ? `<p>${escapeHtml(more)}</p>` : ''}<p>${escapeHtml(advice)}</p>`,
        attachments: [],
        idempotencyKey: `daily-report-alert-${d.shopId}-${hourKey(d.now())}`,
      });
    } catch (e) {
      // Nothing was delivered, so hand the hour back: the next failure may alert.
      try {
        await d.rpc('report_alert_release', { p_now: claimedAt });
      } catch {
        // best effort: the worst case is one quiet hour
      }
      throw e;
    }
  } catch {
    // The reason is dropped on purpose: it could echo a header.
    d.log('daily report: alert could not be sent');
  }
}
