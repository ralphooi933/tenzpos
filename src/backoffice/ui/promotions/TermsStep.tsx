import { DAY_NAMES, WINDOW_ENDS, WINDOW_STARTS, validateTerms, type CampaignForm } from '../../promotions/campaignForm';
import { Field } from '../components/Field';
import { errorBoxClass } from '../../../ui';
import { RadioCard } from './RadioCard';
import { selectClass } from './selectClass';

export function TermsStep({ form, patch, errors }: {
  form: CampaignForm;
  patch: (p: Partial<CampaignForm>) => void;
  errors: ReturnType<typeof validateTerms>;
}) {
  const toggleDay = (d: number): void => patch({ days: form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d] });
  return (
    <>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold text-ink-2">Time limitation</legend>
        <RadioCard name="time" label="All time" hint="Runs whenever the campaign is on." checked={form.timeType === 'all_time'} onChange={() => patch({ timeType: 'all_time' })} />
        <RadioCard name="time" label="Custom date/time" hint="Only on chosen days or hours." checked={form.timeType === 'custom'} onChange={() => patch({ timeType: 'custom' })} />
        {form.timeType === 'custom' ? (
          <div className="ml-7 flex flex-col gap-3 rounded-xl border border-line bg-canvas p-4">
            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm font-medium text-ink-2">Days of the week</legend>
              <div className="flex flex-wrap gap-2">
                {DAY_NAMES.map((d, i) => (
                  <label key={d} className={`flex min-h-12 min-w-14 cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 ${form.days.includes(i) ? 'border-live bg-raised font-semibold' : 'border-line bg-surface'}`}>
                    <input type="checkbox" className="size-4" checked={form.days.includes(i)} onChange={() => toggleDay(i)} />
                    {d}
                  </label>
                ))}
              </div>
              {errors.days ? (
                <p role="alert" className={`text-sm ${errorBoxClass}`}>
                  {errors.days}
                </p>
              ) : null}
            </fieldset>
            <div className="grid max-w-md grid-cols-2 gap-3">
              <Field label="From (daily)">
                <select className={selectClass} value={form.from} onChange={(e) => patch({ from: e.target.value })}>
                  <option value="">All day</option>
                  {WINDOW_STARTS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Until (daily)">
                <select className={selectClass} value={form.to} onChange={(e) => patch({ to: e.target.value })}>
                  <option value="">All day</option>
                  {WINDOW_ENDS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {errors.window ? (
              <p role="alert" className={`text-sm ${errorBoxClass}`}>
                {errors.window}
              </p>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold text-ink-2">Target audience</legend>
        <RadioCard name="audience" label="All audience" checked onChange={() => undefined} />
        <RadioCard name="audience" label="Member segment" hint={'Needs a members list — coming later'} checked={false} disabled />
        <RadioCard name="audience" label="Custom audience" hint={'Needs a members list — coming later'} checked={false} disabled />
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold text-ink-2">Location</legend>
        <RadioCard name="location" label="All locations" hint="Includes new locations added in the future." checked onChange={() => undefined} />
        <RadioCard name="location" label="Selected locations" hint="Only one shop for now" checked={false} disabled />
      </fieldset>
    </>
  );
}
