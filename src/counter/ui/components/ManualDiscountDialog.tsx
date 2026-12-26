import { useState } from 'react';
import { formatRM, type ManualDiscount, type Sen } from '../../../domain';
import { Button, Chip, inputClass } from '../../../ui';
import { Dialog } from './Dialog';
import { NumberPad } from './NumberPad';

export const describeManual = (d: ManualDiscount): string =>
  `${d.kind === 'percent' ? `${d.bp / 100}%` : formatRM(d.sen)} off — ${d.reason}`;

export function ManualDiscountDialog({
  title,
  initial,
  onSave,
  onCancel,
}: {
  title: string;
  initial: ManualDiscount | null;
  onSave: (d: ManualDiscount | null) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<'amount' | 'percent'>(initial?.kind ?? 'amount');
  const [sen, setSen] = useState<Sen>(initial?.kind === 'amount' ? initial.sen : 0);
  const [pct, setPct] = useState(initial?.kind === 'percent' ? String(initial.bp / 100) : '');
  const [reason, setReason] = useState(initial?.reason ?? '');

  const pctNum = /^\d{1,3}$/.test(pct) ? Number(pct) : NaN;
  const valueOk = kind === 'amount' ? sen > 0 : pctNum >= 1 && pctNum <= 100;
  const canSave = valueOk && reason.trim() !== '';

  function save() {
    if (!canSave) return;
    const r = reason.trim();
    onSave(kind === 'amount' ? { kind: 'amount', sen, reason: r } : { kind: 'percent', bp: pctNum * 100, reason: r });
  }

  const toggle = (k: 'amount' | 'percent', label: string) => (
    <Chip selected={kind === k} onClick={() => setKind(k)} className="flex-1 text-lg font-semibold">
      {label}
    </Chip>
  );

  return (
    <Dialog title={title} onClose={onCancel}>
      <div className="mb-4 flex gap-3">
        {toggle('amount', 'RM')}
        {toggle('percent', '%')}
      </div>
      {kind === 'amount' ? (
        <div className="mb-4 flex justify-center">
          <NumberPad value={sen} onChange={setSen} />
        </div>
      ) : (
        <label className="mb-4 block text-lg text-ink-2">
          Percent
          <input
            type="text"
            inputMode="numeric"
            value={pct}
            onChange={(e) => setPct(e.target.value.replace(/\D/g, '').slice(0, 3))}
            placeholder="1–100"
            className={`${inputClass} mt-1 block w-full px-4 text-2xl`}
          />
        </label>
      )}
      <label className="mb-4 block text-lg text-ink-2">
        Reason
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why the discount?"
          className={`${inputClass} mt-1 block w-full px-4 text-xl`}
        />
      </label>
      <div className="flex gap-3">
        {initial && (
          <Button variant="danger" size="lg" onClick={() => onSave(null)} className="flex-1 text-lg font-semibold">
            Remove discount
          </Button>
        )}
        <Button variant="primary" size="lg" disabled={!canSave} onClick={save} className="flex-1 text-xl">
          Save
        </Button>
      </div>
    </Dialog>
  );
}
