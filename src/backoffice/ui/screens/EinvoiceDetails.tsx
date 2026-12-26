import { useCallback, useEffect, useState } from 'react';
import { STATE_CODES, ID_TYPE_LABELS, ID_TYPES, type IdType, type SupplierDetails } from '../../../domain/einvoice';
import { Button, errorBoxClass } from '../../../ui';
import { emptySupplier, loadEinvoiceSettings, saveEinvoiceSettings, saveOutletAddress, type OutletAddress } from '../../services/einvoice';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';

const blankAddress = (outletId: string): OutletAddress => ({ outlet_id: outletId, address1: '', address2: '', city: '', postcode: '', state_code: '', phone: '' });

function StateSelect({ value, onChange }: { value: string; onChange(v: string): void }) {
  return (
    <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose</option>
      {STATE_CODES.filter(([code]) => code !== '17').map(([code, name]) => (
        <option key={code} value={code}>
          {name}
        </option>
      ))}
    </select>
  );
}

export function DetailsTab() {
  const deps = useBoDeps();
  const shop = useShop();
  const outlets = useOutlets();
  const [s, setS] = useState<SupplierDetails | null>(null);
  const [addresses, setAddresses] = useState<OutletAddress[]>([]);
  const [address, setAddress] = useState<OutletAddress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const r = await loadEinvoiceSettings(deps);
    setS(r.supplier);
    setAddresses(r.outlets);
  }, [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => {
      setS(emptySupplier());
      setError(messageOf(e));
    });
  }, [reload]);

  const set = (patch: Partial<SupplierDetails>): void => setS((v) => (v ? { ...v, ...patch } : v));

  async function act(run: () => Promise<void>, done: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await run();
      await reload();
      setNote(done);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!s) return <p className="mt-3 text-ink-2">Loading...</p>;
  const locked = shop.readOnly || busy;
  const text = (label: string, key: keyof SupplierDetails, maxLength: number) => (
    <Field label={label}>
      <input className={inputClass} maxLength={maxLength} value={s[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Field>
  );
  return (
    <div className="mt-3 flex max-w-3xl flex-col gap-3">
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      <form
        aria-label="Business details"
        onSubmit={(e) => {
          e.preventDefault();
          void act(() => saveEinvoiceSettings(deps, s), 'Saved.');
        }}
      >
        <fieldset disabled={locked} className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {text('Registered business name', 'supplier_name', 300)}
          {text('TIN', 'tin', 20)}
          <Field label="Registration type">
            <select className={inputClass} value={s.reg_type} onChange={(e) => set({ reg_type: e.target.value as IdType })}>
              {ID_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ID_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </Field>
          {text('Registration number', 'reg_no', 20)}
          {text('SST number (blank if not registered)', 'sst_no', 35)}
          {text('Tourism tax number (blank if none)', 'ttx_no', 35)}
          <Field label="SST type charged">
            <select className={inputClass} value={s.tax_type} onChange={(e) => set({ tax_type: e.target.value as '01' | '02' })}>
              <option value="02">Service tax</option>
              <option value="01">Sales tax</option>
            </select>
          </Field>
          {text('MSIC code (5 digits)', 'msic_code', 5)}
          {text('Business activity', 'business_activity', 300)}
          {text('Phone', 'phone', 20)}
          {text('Email', 'email', 320)}
          {text('Address', 'address1', 150)}
          {text('Address line 2', 'address2', 150)}
          {text('City', 'city', 50)}
          {text('Postcode', 'postcode', 5)}
          <Field label="State">
            <StateSelect value={s.state_code} onChange={(v) => set({ state_code: v })} />
          </Field>
        </fieldset>
        <Button type="submit" variant="primary" disabled={locked} className="mt-3">
          Save business details
        </Button>
      </form>
      {outlets?.multi ? (
        <Panel title="Outlet addresses">
          <p className="text-sm text-ink-2">Only needed for an outlet whose address differs from the business address.</p>
          <OutletPicker
            className="mt-2"
            outlets={outlets}
            value={address?.outlet_id ?? null}
            allLabel="Choose an outlet"
            onChange={(id) => setAddress(id ? (addresses.find((a) => a.outlet_id === id) ?? blankAddress(id)) : null)}
          />
          {address ? (
            <form
              aria-label="Outlet address"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => saveOutletAddress(deps, address), 'Saved the outlet address.');
              }}
            >
              <fieldset disabled={locked} className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                {(['address1', 'address2', 'city', 'postcode', 'phone'] as const).map((key) => (
                  <Field key={key} label={{ address1: 'Outlet address (blank to use the business address)', address2: 'Outlet address line 2', city: 'Outlet city', postcode: 'Outlet postcode', phone: 'Outlet phone' }[key]}>
                    <input className={inputClass} value={address[key]} onChange={(e) => setAddress({ ...address, [key]: e.target.value })} />
                  </Field>
                ))}
                <Field label="Outlet state">
                  <StateSelect value={address.state_code} onChange={(v) => setAddress({ ...address, state_code: v })} />
                </Field>
              </fieldset>
              <Button type="submit" disabled={locked} className="mt-3">
                Save outlet address
              </Button>
            </form>
          ) : null}
        </Panel>
      ) : null}
    </div>
  );
}
