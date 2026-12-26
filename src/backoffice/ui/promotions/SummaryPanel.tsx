import { forwardRef, useEffect, useState } from 'react';
import { formatRM } from '../../../domain/money';
import {
  conditionLine,
  periodText,
  timeLimitText,
  toConditionInput,
  validateConditionForm,
  valueText,
  type CampaignForm,
  type ConditionForm,
} from '../../promotions/campaignForm';
import { campaignAnalytics, type CampaignAnalytics } from '../../services/promotions';
import { errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-ink-3">{label}</dt>
      <dd className="mt-0.5 text-sm text-ink">{children}</dd>
    </div>
  );
}

/** What the saved campaign has done so far, from the sales that used its conditions. */
const Analytics = forwardRef<HTMLElement, { campaignId: string }>(function Analytics({ campaignId }, ref) {
  const deps = useBoDeps();
  const [data, setData] = useState<CampaignAnalytics | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    campaignAnalytics(deps, campaignId).then(
      (a) => live && setData(a),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [deps, campaignId]);
  const stat = (label: string, value: string) => (
    <div className="rounded-xl bg-raised p-3">
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="mt-0.5 text-lg font-bold tabular-nums">{value}</dd>
    </div>
  );
  return (
    <section ref={ref} tabIndex={-1} aria-label="Analytics" className="mt-5 border-t border-line pt-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-live">
      <h3 className="text-xs font-bold uppercase tracking-wide text-ink-3">Analytics</h3>
      {failed ? (
        <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>
          Could not load analytics.
        </p>
      ) : data === null ? (
        <p className="mt-2 text-sm text-ink-3">Loading...</p>
      ) : (
        <dl className="mt-2 grid grid-cols-2 gap-2">
          {stat('Sales count', String(data.salesCount))}
          {stat('Revenue', formatRM(data.revenueSen))}
          {stat('Discount given', formatRM(data.discountSen))}
          {stat('Units discounted', String(data.unitsDiscounted))}
        </dl>
      )}
    </section>
  );
});

/** The live summary beside the wizard: it follows every change, and shows analytics for a saved campaign. */
export function SummaryPanel({
  form,
  conditions,
  savedId,
  analyticsRef,
}: {
  form: CampaignForm;
  conditions: ConditionForm[];
  savedId: string | null;
  analyticsRef: React.Ref<HTMLElement>;
}) {
  return (
    <aside aria-label="Summary" className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="text-lg font-bold tracking-tight">Summary</h2>
      <dl className="mt-3 flex flex-col gap-3">
        <Row label="Campaign name">{form.name.trim() || <span className="text-ink-3">Not set yet</span>}</Row>
        <Row label="Campaign period">{periodText(form)}</Row>
        <Row label="Discount conditions">
          {conditions.length === 0 ? (
            <span className="text-ink-3">None yet</span>
          ) : (
            <ol className="flex list-decimal flex-col gap-1 pl-4">
              {conditions.map((c) => {
                const input = toConditionInput(c);
                const unfinished = Object.keys(validateConditionForm(c)).length > 0;
                return <li key={c.key}>{conditionLine(input, unfinished ? 'Not finished' : valueText(input))}</li>;
              })}
            </ol>
          )}
        </Row>
        <Row label="Time limitation">{timeLimitText(form)}</Row>
        <Row label="Target audience">All audience</Row>
        <Row label="Available at">All locations (includes new locations added in the future)</Row>
      </dl>
      {savedId ? <Analytics ref={analyticsRef} campaignId={savedId} /> : null}
    </aside>
  );
}
