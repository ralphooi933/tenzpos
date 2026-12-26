import { Field, inputClass } from '../components/Field';

export function MonthField({ value, onChange }: { value: string; onChange(v: string): void }) {
  return (
    <Field label="Month">
      <input type="month" className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}
