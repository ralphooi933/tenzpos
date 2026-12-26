import { DateField } from '../../../shared/DateField';
import { validateGeneral, type CampaignForm } from '../../promotions/campaignForm';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { RadioCard } from './RadioCard';
import { selectClass } from './selectClass';

export function GeneralStep({ form, patch, errors }: {
  form: CampaignForm;
  patch: (p: Partial<CampaignForm>) => void;
  errors: ReturnType<typeof validateGeneral>;
}) {
  const descLen = form.description.length;
  return (
    <>
      <Field label="Campaign name" error={errors.name}>
        <input className={selectClass} value={form.name} aria-invalid={errors.name ? 'true' : undefined} autoFocus onChange={(e) => patch({ name: e.target.value })} />
      </Field>
      <div className="flex flex-col gap-1">
        <Field label="Description (optional)" error={errors.description}>
          <textarea className={inputClass} rows={3} value={form.description} onChange={(e) => patch({ description: e.target.value })} />
        </Field>
        <p data-testid="description-count" className={`text-right text-xs ${descLen > 500 ? 'text-danger' : 'text-ink-3'}`}>
          {descLen}/500
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Start date" error={errors.startDate}>
          <DateField className={dateBoxClass} value={form.startDate} onChange={(startDate) => patch({ startDate })} />
        </Field>
        <Field label="Start time (optional)">
          <input type="time" className={selectClass} value={form.startTime} onChange={(e) => patch({ startTime: e.target.value })} />
        </Field>
        <Field label="End date (optional)" error={errors.endDate}>
          <DateField clearable className={dateBoxClass} value={form.endDate} onChange={(endDate) => patch(endDate === '' ? { endDate, endTime: '' } : { endDate })} />
        </Field>
        <Field label="End time (optional)">
          <input type="time" className={selectClass} value={form.endTime} onChange={(e) => patch({ endTime: e.target.value })} />
        </Field>
      </div>
      <p className="-mt-3 text-sm text-ink-2">Leave the end date blank and the campaign never ends. An end date without a time runs through that whole day.</p>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium text-ink-2">Trigger</legend>
        <RadioCard name="trigger" label="Making order" hint="Applies when a customer makes an order." checked onChange={() => undefined} />
      </fieldset>
    </>
  );
}
