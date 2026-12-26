// The run orchestrator. All time comes from d.now() and all I/O from d, so it imports nothing from
// Node or Deno and the tests drive it with fakes. Exactly-once is the database's job: every send
// follows a successful report_claim, and the Resend Idempotency-Key (daily-report-<shop>-<date>-v<version>)
// covers the one gap a claim cannot, a send that succeeded but whose record did not (a retry with a
// changed body gets Resend's 409 invalid_idempotent_request, which counts as delivered).
import { mytInstant } from '../../../../src/domain/time.ts';
import { sha256Hex } from '../bytes.ts';
import { problemsIn, sendAlert } from './alert.ts';
import { assertSnapshot, buildReport, fingerprint, subjectFor } from './build.ts';
import { attachmentName, buildWorkbook } from './excel.ts';
import { escapeHtml, renderEmailHtml, renderEmailText } from './render.ts';
import { driveFileName, driveSoFarName } from './drive.ts';
import { isIdempotencyConflict, redact, type EmailMessage } from './resend.ts';
import { catchUpPlan, planRun } from './schedule.ts';
import type { ReportSnapshot } from './types.ts';

export { sha256Hex };

export interface RunDeps {
  now(): Date;
  from: string; // REPORT_FROM
  /** Every shop shares one Resend account, so each idempotency key names its shop. */
  shopId: string;
  shopName?(): Promise<string | null>;
  /**
   * report_recipients: the addresses of the shop's own people, those outside who said yes, and those not yet asked or
   * waiting. Unset (a self-hosted copy): the settings' addresses are used as they are.
   */
  recipients?(): Promise<{ own: string[]; confirmed: string[]; unconfirmed: string[] }>;
  /** APP_URL, for the link in a confirmation email. */
  appUrl?: string;
  /** ALERT_EMAIL: who hears about a failed report. Unset or empty means no alert. */
  alertEmail?: string;
  getSettings(): Promise<{ emails: string[]; sendTime: string }>;
  /** The business date of the oldest report_runs row, or null when nothing has ever been reported. */
  firstReportDate(): Promise<string | null>;
  rpc(
    name:
      | 'report_claim' | 'report_finish' | 'report_snapshot' | 'report_alert_claim' | 'report_alert_release'
      | 'report_device_claim' | 'report_device_release' | 'report_test_claim' | 'report_confirm_claim',
    args: Record<string, unknown>): Promise<unknown>;
  /**
   * Set when DRIVE_WEBHOOK_URL and DRIVE_WEBHOOK_TOKEN are both present: the workbook is saved to Drive
   * and no email is sent (so Resend and recipients are not needed). Unset: email, exactly as before.
   */
  drive?: { upload(fileName: string, bytes: Uint8Array): Promise<{ fileId: string }> };
  email: { send(m: EmailMessage): Promise<{ id: string }> };
  log(line: string): void;
}

export type RunOutcome = {
  date: string;
  status: 'sent' | 'incomplete' | 'failed' | 'skipped';
  version?: number;
  reason?: string;
};

const MAX_ERROR_CHARS = 300;
const RESEND_WINDOW_DAYS = 30;
/** A run claims at most this many sends (catch-up and updates together), so one run stays well inside the function's time limit. */
export const MAX_SENDS_PER_RUN = 3;
/**
 * What one scheduled run may spend: every send plus one alert, each bounded by the 15 s Resend timeout.
 * The schedule migration makes pg_net wait exactly this long (timeout_milliseconds), and a test pins both.
 */
export const RUN_BUDGET_MS = 90_000;
/**
 * Recorded (and shown in Settings) when Resend answered 409 invalid_idempotent_request: an earlier attempt
 * with the same key was accepted. That is strong evidence of delivery, not proof, so it is flagged.
 */
export const CONFIRMED_BY_IDEMPOTENCY = 'confirmed by idempotency';
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errText(e: unknown): string {
  return redact(e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR_CHARS);
}

function parseClaim(raw: unknown): { claimed: boolean; version: number; reason: string } {
  const r = (raw ?? {}) as { claimed?: unknown; version?: unknown; reason?: unknown };
  return {
    claimed: r.claimed === true,
    version: typeof r.version === 'number' ? r.version : 0,
    reason: typeof r.reason === 'string' ? r.reason : 'unknown',
  };
}

async function snapshotOf(d: RunDeps, date: string): Promise<ReportSnapshot> {
  const snap = await d.rpc('report_snapshot', { p_date: date, p_now: d.now().toISOString() });
  assertSnapshot(snap); // a clear error here, before anything is hashed, built or sent
  return snap;
}

interface Composed {
  /** Resend's id for the email; null when the send was confirmed by idempotency alone. */
  id: string | null;
  delivery: 'sent' | 'incomplete';
  warnings: string[];
}

async function composeAndSend(
  d: RunDeps,
  emails: string[],
  snap: ReportSnapshot,
  o: { version: number; test: boolean; idempotencyKey: string; fileName?: string },
): Promise<Composed> {
  const model = buildReport(snap, { now: d.now(), test: o.test });
  const xlsx = await buildWorkbook(snap);
  if (d.drive) {
    // Drive replaces the email. A same-named file is overwritten, so a retry or an update is harmless.
    const { fileId } = await d.drive.upload(o.fileName ?? driveFileName(snap.business.name, snap.date), xlsx);
    return { id: fileId, delivery: model.delivery, warnings: model.warnings };
  }
  try {
    const sent = await d.email.send({
      from: d.from,
      to: emails,
      subject: subjectFor(model, { version: o.version, test: o.test }),
      html: renderEmailHtml(model),
      text: renderEmailText(model),
      attachments: [{ filename: attachmentName(snap.date), content: xlsx }],
      idempotencyKey: o.idempotencyKey,
    });
    return { id: sent.id, delivery: model.delivery, warnings: model.warnings };
  } catch (e) {
    // Resend only knows this key because an earlier attempt of this very report was accepted (the crash
    // happened after the send, before the record), and the retry's body differs, for example a later
    // sale. The owner has the report, so this is delivered, not failed.
    if (isIdempotencyConflict(e)) return { id: null, delivery: model.delivery, warnings: model.warnings };
    throw e;
  }
}

/** Sends a claimed (date, version) and records the result. Never throws. */
async function sendClaimed(d: RunDeps, emails: string[], date: string, version: number, known?: ReportSnapshot): Promise<RunOutcome> {
  let result: Composed;
  let hash: string;
  try {
    const snap = known ?? (await snapshotOf(d, date));
    hash = await fingerprint(snap);
    result = await composeAndSend(d, emails, snap, { version, test: false, idempotencyKey: `daily-report-${d.shopId}-${date}-v${version}` });
  } catch (e) {
    const error = errText(e);
    d.log(`daily report ${date} v${version}: failed (${error})`);
    try {
      await d.rpc('report_finish', {
        p_date: date, p_version: version, p_status: 'failed', p_error: error, p_response: null, p_data_hash: null, p_warnings: [],
      });
    } catch (e2) {
      d.log(`daily report ${date} v${version}: could not record the failure (${errText(e2)})`);
    }
    return { date, status: 'failed', version, reason: error };
  }
  try {
    await d.rpc('report_finish', {
      p_date: date, p_version: version, p_status: result.delivery, p_error: null,
      p_response: result.id === null ? { id: null, note: CONFIRMED_BY_IDEMPOTENCY } : { id: result.id },
      p_data_hash: hash, p_warnings: result.warnings,
    });
  } catch (e) {
    // The email went out but the record did not. The row stays `sending`, is reclaimed after the stale
    // window, and the retry reuses the same Idempotency-Key, so Resend does not send a second copy.
    d.log(`daily report ${date} v${version}: sent but not recorded (${errText(e)})`);
    return { date, status: 'failed', version, reason: 'sent but not recorded' };
  }
  d.log(`daily report ${date} v${version}: ${result.delivery}`);
  return result.id === null
    ? { date, status: result.delivery, version, reason: CONFIRMED_BY_IDEMPOTENCY }
    : { date, status: result.delivery, version };
}

/** Asks an address outside the shop whether it wants the reports. The database limits how often. */
async function askToConfirm(d: RunDeps, to: string): Promise<void> {
  const token = crypto.randomUUID() + crypto.randomUUID();
  if ((await d.rpc('report_confirm_claim', { p_email: to, p_token_hash: await sha256Hex(token) })) !== true) return;
  const shop = (await d.shopName?.()) ?? 'A shop';
  const link = `${d.appUrl!.replace(/\/+$/, '')}/backoffice.html?confirm=${token}`;
  const text = `${shop} wants to email you its daily sales report from TenzPOS. To receive it, open this link within 7 days and confirm: ${link}\n\nIf you do not know this shop, do nothing: nothing more will be sent.`;
  await d.email.send({
    from: d.from,
    to: [to],
    subject: 'Confirm that you want a daily sales report',
    text,
    html: `<p>${escapeHtml(text).replaceAll('\n', '<br>')}</p>`,
    attachments: [],
    idempotencyKey: `report-confirm-${await sha256Hex(token)}`,
  });
}

/** Who the report goes to now. Those outside the shop who have not said yes are asked, not sent the figures. */
async function addressesFor(d: RunDeps, emails: string[]): Promise<{ all: string[]; own: string[] }> {
  if (d.drive || !d.recipients) return { all: emails, own: emails };
  const r = await d.recipients();
  if (d.appUrl) {
    for (const to of r.unconfirmed) {
      try {
        await askToConfirm(d, to);
      } catch (e) {
        d.log(`daily report: could not ask a new recipient (${errText(e)})`);
      }
    }
  }
  return { all: [...r.own, ...r.confirmed], own: r.own };
}

/** Spends one send from the run's budget. */
interface Budget {
  left: number;
}

/**
 * One date: claim it as a new (or failed, or silent) report; if it was already delivered and may still be
 * re-checked, send an update when the figures changed. Returns null when there was nothing to do.
 */
async function processDate(d: RunDeps, emails: string[], date: string, recheck: boolean, budget: Budget): Promise<RunOutcome | null> {
  const c = parseClaim(
    await d.rpc('report_claim', { p_date: date, p_kind: 'scheduled', p_data_hash: null, p_allow_new: true, p_now: d.now().toISOString() }),
  );
  if (c.claimed) {
    budget.left -= 1;
    return sendClaimed(d, emails, date, c.version);
  }
  if (c.reason !== 'already sent') return { date, status: 'skipped', reason: c.reason };
  if (!recheck) return null;

  // Already delivered: send an update only if the figures changed since.
  const snap = await snapshotOf(d, date);
  const hash = await fingerprint(snap);
  const u = parseClaim(
    await d.rpc('report_claim', { p_date: date, p_kind: 'updated', p_data_hash: hash, p_allow_new: true, p_now: d.now().toISOString() }),
  );
  if (!u.claimed) return u.reason === 'unchanged' ? null : { date, status: 'skipped', reason: u.reason };
  budget.left -= 1;
  return sendClaimed(d, emails, date, u.version, snap);
}

/**
 * One scheduled run. Every undelivered day whose send time has come, within the last 7 days, is sent,
 * oldest first, at most MAX_SENDS_PER_RUN per run (the next run continues). Today, and yesterday until
 * 06:00 MYT, are also re-checked for an updated report. Days with nothing to do are not listed.
 */
export async function runScheduled(d: RunDeps): Promise<RunOutcome[]> {
  const settings = await d.getSettings();
  if (settings.emails.length === 0 && !d.drive) return [];
  const emails = (await addressesFor(d, settings.emails)).all;
  if (emails.length === 0 && !d.drive) return [];
  const budget: Budget = { left: MAX_SENDS_PER_RUN };
  const outcomes: RunOutcome[] = [];
  // Catch-up never reaches back before reporting began: with no history, only the latest due day is sent
  // (going live must not mail a week of back-dated reports); otherwise nothing earlier than the first run.
  const first = await d.firstReportDate();
  const plan = catchUpPlan(d.now(), settings.sendTime);
  const dates = first === null ? plan.slice(-1) : plan.filter((p) => p.date >= first);
  for (const { date, recheck } of dates) {
    if (budget.left <= 0) break;
    try {
      const outcome = await processDate(d, emails, date, recheck, budget);
      if (outcome) outcomes.push(outcome);
    } catch (e) {
      const reason = errText(e);
      d.log(`daily report ${date}: run error (${reason})`);
      outcomes.push({ date, status: 'failed', reason });
    }
  }
  await sendAlert(d, problemsIn(outcomes));
  return outcomes;
}

/**
 * The test report: today so far, subject prefixed [TEST], nothing recorded. `requestId` is made once per
 * click in Settings and becomes the Idempotency-Key, so a retried request never emails twice.
 */
export async function runTest(d: RunDeps, requestId: string): Promise<{ sentTo: number }> {
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('rejected: bad request id');
  const settings = await d.getSettings();
  if (settings.emails.length === 0 && !d.drive) throw new Error('rejected: no recipients');
  const { today } = planRun(d.now(), settings.sendTime);
  // A test goes only to the shop's own people, a few times a day.
  const emails = (await addressesFor(d, settings.emails)).own;
  if (emails.length === 0 && !d.drive) throw new Error('rejected: a test goes only to the confirmed email of someone in this shop; add yours');
  if (!d.drive && (await d.rpc('report_test_claim', {})) !== true) throw new Error('rejected: too many test reports today; try again tomorrow');
  const snap = await snapshotOf(d, today);
  await composeAndSend(d, emails, snap, {
    version: 1,
    test: true,
    idempotencyKey: `daily-report-test-${d.shopId}-${requestId}`,
    fileName: driveSoFarName(snap.business.name, today, d.now()),
  });
  d.log(`daily report test sent for ${today}`);
  return { sentTo: d.drive ? 0 : emails.length };
}

export async function runResend(d: RunDeps, date: string): Promise<RunOutcome> {
  const { today } = planRun(d.now(), '00:00');
  const [y, m, day] = today.split('-').map(Number) as [number, number, number];
  const oldest = new Date(Date.UTC(y, m - 1, day - RESEND_WINDOW_DAYS)).toISOString().slice(0, 10);
  if (typeof date !== 'string' || mytInstant(date, '00:00') === null || date > today || date < oldest) {
    throw new Error('rejected: date out of range');
  }
  const settings = await d.getSettings();
  if (settings.emails.length === 0 && !d.drive) throw new Error('rejected: no recipients');
  const emails = (await addressesFor(d, settings.emails)).all;
  if (emails.length === 0 && !d.drive) throw new Error('rejected: no recipient has confirmed yet');
  const c = parseClaim(
    await d.rpc('report_claim', { p_date: date, p_kind: 'resend', p_data_hash: null, p_allow_new: true, p_now: d.now().toISOString() }),
  );
  if (!c.claimed) return { date, status: 'skipped', reason: c.reason };
  return sendClaimed(d, emails, date, c.version);
}

export type TodayOutcome = { outcome: 'saved'; fileName: string } | { outcome: 'not_configured' } | { outcome: 'limit_reached' };

/** Max on-demand tablet uploads per Malaysia day, for the whole shop. */
export const DEVICE_RUNS_PER_DAY = 6;

/**
 * The tablet's "Save today's report to Drive": today so far, saved as "... (so far HH.mm).xlsx".
 * It claims nothing in report_runs, so it never marks the day delivered and never uses the email or
 * update cap. A separate per-day counter limits it; a failed upload gives its slot back.
 */
export async function runToday(d: RunDeps): Promise<TodayOutcome> {
  if (!d.drive) return { outcome: 'not_configured' };
  const { today } = planRun(d.now(), '00:00');
  const ok = await d.rpc('report_device_claim', { p_date: today, p_limit: DEVICE_RUNS_PER_DAY, p_now: d.now().toISOString() });
  if (ok !== true) return { outcome: 'limit_reached' };
  try {
    const snap = await snapshotOf(d, today);
    const fileName = driveSoFarName(snap.business.name, today, d.now());
    await composeAndSend(d, [], snap, { version: 1, test: true, idempotencyKey: '', fileName });
    d.log(`daily report saved to Drive for ${today} (so far)`);
    return { outcome: 'saved', fileName };
  } catch (e) {
    try {
      await d.rpc('report_device_release', { p_date: today });
    } catch {
      /* the slot stays used; harmless */
    }
    throw e;
  }
}
