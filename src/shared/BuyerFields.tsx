import type { ReactNode } from 'react';
import { ID_TYPE_LABELS, ID_TYPES, STATE_CODES, type BuyerDetails, type IdType } from '../domain/einvoice';
import { inputClass } from '../ui';

/** The buyer's details for an e-invoice, as the counter and the back office both ask for them. */
export function BuyerFields({ value, onChange, disabled }: { value: BuyerDetails; onChange: (b: BuyerDetails) => void; disabled?: boolean }) {
  const set = (patch: Partial<BuyerDetails>): void => onChange({ ...value, ...patch });
  const field = (label: string, control: ReactNode, wide = false) => (
    <label className={`flex flex-col gap-1 ${wide ? 'col-span-2' : ''}`}>
      <span className="text-sm font-medium text-ink-2">{label}</span>
      {control}
    </label>
  );
  const text = (key: keyof BuyerDetails, maxLength: number, type = 'text') => (
    <input
      type={type}
      className={inputClass}
      maxLength={maxLength}
      autoComplete="off"
      disabled={disabled}
      value={value[key]}
      onChange={(e) => set({ [key]: e.target.value })}
    />
  );
  return (
    <div className="grid grid-cols-2 gap-3">
      {field('Buyer name', text('name', 300), true)}
      {field('TIN', text('tin', 20))}
      {field(
        'ID type',
        <select className={inputClass} disabled={disabled} value={value.idType} onChange={(e) => set({ idType: e.target.value as IdType | '' })}>
          <option value="">Choose</option>
          {ID_TYPES.map((t) => (
            <option key={t} value={t}>
              {ID_TYPE_LABELS[t]}
            </option>
          ))}
        </select>,
      )}
      {field('ID number', text('idNo', 20))}
      {field('Phone', text('phone', 20, 'tel'))}
      {field('Email', text('email', 320, 'email'), true)}
      {field('Address', text('address1', 150), true)}
      {field('Address line 2 (optional)', text('address2', 150), true)}
      {field('City', text('city', 50))}
      {field('Postcode', text('postcode', 10))}
      {field(
        'State',
        <select className={inputClass} disabled={disabled} value={value.stateCode} onChange={(e) => set({ stateCode: e.target.value })}>
          <option value="">Choose</option>
          {STATE_CODES.map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </select>,
      )}
      {field('Country (3 letters)', text('countryCode', 3))}
    </div>
  );
}
