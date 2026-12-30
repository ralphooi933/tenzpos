import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDateDMY } from '../../../domain/time';
import { describeResend, loadReportRuns, resendReport, sendTestReport, type ReportRunRow } from '../../services/reports';
import { loadSettings, saveReport, waitingRecipients } from '../../services/settings';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Field, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';
import { Section } from './SettingsSection';

/** The report form's two boxes, as they are on the server. */
export interface SavedReport {
  emails: string;
  sendTime: string;
}

export const asSaved = (report: { emails: string[]; sendTime: string }): SavedReport => ({ emails: report.emails.join(', '), sendTime: report.sendTime });

/** Who gets the daily report and when, then what was sent. */
export function ReportSettings({ saved, onSaved }: { saved: SavedReport; onSaved: (report: SavedReport) => void }) {
  const deps = useBoDeps();
  const shop = useShop();
  const [emailsText, setEmailsText] = useState(saved.emails);
  const [sendTime, setSendTime] = useState(saved.sendTime);
  const [waiting, setWaiting] = useState<string[]>([]);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportSaved, setReportSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  // The test send is held back while the form differs from what was last saved.
  const dirty = emailsText !== saved.emails || sendTime !== saved.sendTime;

  // Which report addresses have yet to say yes; asked again after each save. A self-hosted server has no such step.
  useEffect(() => {
    if (!shop.billingOn) return;
    let live = true;
    waitingRecipients(deps).then(
      (w) => live && setWaiting(w),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [deps, shop.billingOn, saved]);

  async function submitReport(e: FormEvent) {
    e.preventDefault();
    setReportSaved(false);
    setReportError(null);
    setBusy(true);
    try {
      await saveReport(deps, { emails: [emailsText], sendTime }, { emails: [saved.emails], sendTime: saved.sendTime });
      const fresh = asSaved((await loadSettings(deps)).report);
      setEmailsText(fresh.emails);
      setSendTime(fresh.sendTime);
      onSaved(fresh);
      setReportSaved(true);
    } catch (err) {
      setReportError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form aria-label="Report settings" onSubmit={(e) => void submitReport(e)} className="mt-4 max-w-2xl">
        <Section title="Report email and send time">
          <p className="text-sm text-ink-2">
            The daily sales report is emailed to these addresses at the send time. Leave the list empty to turn it off.
          </p>
          <Field label="Report emails">
            <input
              className={inputClass}
              placeholder="name@example.com, name2@example.com"
              value={emailsText}
              onChange={(e) => {
                setReportSaved(false);
                setEmailsText(e.target.value);
              }}
            />
          </Field>
          {waiting.length > 0 ? (
            <p className="text-sm text-ink-2">
              {`Not confirmed yet: ${waiting.join(', ')}. An address that is not somebody in this shop gets an email to confirm first; press "Send test report" after saving to send it now.`}
            </p>
          ) : null}
          <Field label="Send time (Malaysia time)">
            <input
              className={inputClass}
              placeholder="21:30"
              value={sendTime}
              onChange={(e) => {
                setReportSaved(false);
                setSendTime(e.target.value);
              }}
            />
          </Field>
          {reportError ? (
            <p role="alert" className={`text-sm ${errorBoxClass}`}>
              {reportError}
            </p>
          ) : null}
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={busy} className="text-sm">
              Save report settings
            </Button>
            {reportSaved ? (
              <span role="status" className="text-sm text-success">
                Report settings saved
              </span>
            ) : null}
          </div>
        </Section>
      </form>

      <ReportDelivery dirty={dirty} />
    </>
  );
}

function ReportDelivery({ dirty }: { dirty: boolean }) {
  const deps = useBoDeps();
  const [runs, setRuns] = useState<ReportRunRow[]>([]);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [testSending, setTestSending] = useState(false);
  const [testNote, setTestNote] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [resendNote, setResendNote] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);

  // False once the screen is gone, so a slow reload never sets state on an unmounted screen.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const reloadRuns = useCallback(
    () =>
      loadReportRuns(deps).then(
        (r) => {
          if (!live.current) return;
          setRuns(r);
          setRunsError(null);
        },
        (e: unknown) => {
          if (live.current) setRunsError(reasonOf(e));
        },
      ),
    [deps],
  );

  useEffect(() => {
    void reloadRuns();
  }, [reloadRuns]);

  async function sendTest() {
    setTestNote(null);
    setTestError(null);
    setTestSending(true);
    try {
      const { sentTo } = await sendTestReport(deps, crypto.randomUUID()); // one id per click
      setTestNote(`Test report sent to ${sentTo} ${sentTo === 1 ? 'address' : 'addresses'}`);
    } catch (err) {
      setTestError(reasonOf(err));
    } finally {
      setTestSending(false);
    }
    void reloadRuns();
  }

  async function resend(date: string) {
    setConfirmKey(null);
    setResendNote(null);
    setResendError(null);
    setResending(true);
    try {
      const result = describeResend(date, await resendReport(deps, date));
      if (result.ok) setResendNote(result.message);
      else setResendError(result.message);
    } catch (err) {
      setResendError(reasonOf(err));
    } finally {
      setResending(false);
    }
    void reloadRuns();
  }

  return (
    <div className="mt-4 max-w-2xl">
      <Section title="Report delivery">
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={testSending || dirty} onClick={() => void sendTest()} className="text-sm">
            Send test report now
          </Button>
          {dirty ? <span className="text-sm text-ink-2">Save the addresses first</span> : null}
          {testNote ? (
            <span role="status" className="text-sm text-success">
              {testNote}
            </span>
          ) : null}
        </div>
        {testError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {testError}
          </p>
        ) : null}

        {runsError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {runsError}
          </p>
        ) : null}
        {runs.length === 0 ? (
          <p className="text-sm text-ink-2">No reports have been sent yet.</p>
        ) : (
          <table aria-label="Report runs" className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-ink-3">
              <tr>
                <th className="py-1 pr-3 font-medium">Date</th>
                <th className="py-1 pr-3 font-medium">Version</th>
                <th className="py-1 pr-3 font-medium">Status</th>
                <th className="py-1 pr-3 font-medium">Error</th>
                <th className="py-1 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const key = `${run.date}:${run.version}`;
                const confirming = confirmKey === key;
                return (
                  <tr key={key} className="border-t border-line-soft hover:bg-surface">
                    <td className="py-1 pr-3">{formatDateDMY(run.date)}</td>
                    <td className="py-1 pr-3">{run.version}</td>
                    <td className="py-1 pr-3">
                      {run.confirmedByRetry && (run.status === 'sent' || run.status === 'incomplete')
                        ? `${run.status === 'sent' ? 'Sent' : 'Incomplete'} (confirmed on retry — check the inbox)`
                        : run.status}
                    </td>
                    <td className="py-1 pr-3 text-danger">{run.error ?? ''}</td>
                    <td className="py-1">
                      <Button
                        disabled={resending}
                        onClick={() => (confirming ? void resend(run.date) : setConfirmKey(key))}
                        className="text-sm"
                      >
                        {confirming ? 'Confirm resend' : 'Resend'}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {resendNote ? (
          <p role="status" className="text-sm text-success">
            {resendNote}
          </p>
        ) : null}
        {resendError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {resendError}
          </p>
        ) : null}
      </Section>
    </div>
  );
}
