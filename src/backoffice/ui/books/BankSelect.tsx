import { useEffect, useState } from 'react';
import { bankLabel, moneyOverview, type BankAccount } from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';

/** The shop's bank accounts that are in use, and the chosen one (the first until another is picked). */
export function useBankChoice(): { banks: BankAccount[]; bankId: string; setBankId(id: string): void } {
  const deps = useBoDeps();
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [chosen, setBankId] = useState('');
  useEffect(() => {
    let live = true;
    // Without the list the money goes to the first account, as before there were others.
    moneyOverview(deps).then((o) => live && setBanks(o.banks.filter((b) => b.active)), () => undefined);
    return () => {
      live = false;
    };
  }, [deps]);
  return { banks, bankId: chosen || banks[0]?.id || '', setBankId };
}

/** Asked only when there is more than one account to choose from. */
export function BankSelect({ label, banks, value, onChange }: { label: string; banks: BankAccount[]; value: string; onChange(id: string): void }) {
  if (banks.length < 2) return null;
  return (
    <Field label={label}>
      <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value)}>
        {banks.map((b) => (
          <option key={b.id} value={b.id}>{bankLabel(b)}</option>
        ))}
      </select>
    </Field>
  );
}
