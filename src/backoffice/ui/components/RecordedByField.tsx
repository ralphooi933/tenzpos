import type { StaffRow } from '../../services/staff';
import { Field, inputClass } from './Field';

/** Which owner a change is recorded under. Shown only when there is more than one to choose from. */
export function RecordedByField({ owners, value, onChange }: { owners: Array<Pick<StaffRow, 'id' | 'name'>>; value: string; onChange: (id: string) => void }) {
  if (owners.length <= 1) return null;
  return (
    <Field label="Recorded by">
      <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value)}>
        {owners.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </Field>
  );
}
