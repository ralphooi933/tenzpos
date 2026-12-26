import { useState } from 'react';
import { type ReservationSettings, type Sen } from '../../../domain';
import { Button } from '../../../ui';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';

export function ReservationSettingsPanel({ settings, busy, onSave }: { settings: ReservationSettings; busy: boolean; onSave: (s: ReservationSettings) => Promise<boolean> }) {
  const [minutes, setMinutes] = useState(String(settings.sittingMinutes));
  const [party, setParty] = useState(settings.depositPartySize === null ? '' : String(settings.depositPartySize));
  const [amount, setAmount] = useState<Sen | null>(settings.defaultDepositSen);
  const [saved, setSaved] = useState(false);
  return (
    <Panel title="Reservation settings" className="mt-6 max-w-xl">
      <form
        aria-label="Reservation settings form"
        className="mt-2 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          void onSave({
            sittingMinutes: Number(minutes), depositPartySize: party.trim() === '' ? null : Number(party), defaultDepositSen: amount ?? 0,
          }).then(setSaved);
        }}
      >
        <Field label="Sitting length (minutes)">
          <input type="number" min={15} max={600} required className={inputClass} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </Field>
        <Field label="Ask for a deposit from this many people (empty: never)">
          <input type="number" min={1} max={500} className={inputClass} value={party} onChange={(e) => setParty(e.target.value)} />
        </Field>
        <MoneyInput label="Usual deposit" value={amount} onChange={setAmount} />
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" className="text-sm" disabled={busy}>Save settings</Button>
          {saved ? <span role="status" className="text-sm text-success">Saved</span> : null}
        </div>
      </form>
    </Panel>
  );
}
