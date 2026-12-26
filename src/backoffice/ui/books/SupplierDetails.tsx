import { useEffect, useState } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import { fullBank, saveSupplierBank, saveSupplierDetails, type ApSupplier } from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { useApInfo } from './apCommon';

/** What supplier bills need to know about a supplier: numbers, payment terms and where to pay them. */
export function SupplierDetails({ supplierId }: { supplierId: string }) {
  const { info, error, reload } = useApInfo();
  const supplier = info?.suppliers.find((s) => s.id === supplierId);
  if (error) return <p role="alert" className={`mt-3 ${errorBoxClass}`}>{error}</p>;
  if (!supplier || !info) return null;
  // Without the add-on there is nothing to fill in; what was saved while the shop had it can still be read.
  if (!info.available && !supplier.accountNoMasked && !supplier.registrationNo && !supplier.tin && !supplier.sstNo) return null;
  return <Details key={supplier.id} supplier={supplier} isOwner={info.isOwner} locked={!info.available} onSaved={reload} />;
}

function Details({ supplier, isOwner, locked, onSaved }: { supplier: ApSupplier; isOwner: boolean; locked: boolean; onSaved(): Promise<void> }) {
  const deps = useBoDeps();
  const readOnly = useShop().readOnly || locked;
  const [d, setD] = useState({ registrationNo: supplier.registrationNo, tin: supplier.tin, sstNo: supplier.sstNo, termsDays: supplier.termsDays });
  const [bank, setBank] = useState<{ bankName: string; accountName: string; accountNo: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (isOwner) fullBank(deps, supplier.id).then(setBank).catch((e: unknown) => setError(messageOf(e)));
  }, [deps, supplier.id, isOwner]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await action();
      setNote(done);
      await onSaved();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 flex max-w-3xl flex-col gap-3">
      <Panel title="For bills and payments">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Company registration number (SSM)"><input className={inputClass} maxLength={40} value={d.registrationNo} onChange={(e) => setD({ ...d, registrationNo: e.target.value })} /></Field>
          <Field label="Tax number (TIN)"><input className={inputClass} maxLength={30} value={d.tin} onChange={(e) => setD({ ...d, tin: e.target.value })} /></Field>
          <Field label="SST number"><input className={inputClass} maxLength={30} value={d.sstNo} onChange={(e) => setD({ ...d, sstNo: e.target.value })} /></Field>
          <Field label="Time to pay">
            <select className={inputClass} value={d.termsDays} onChange={(e) => setD({ ...d, termsDays: Number(e.target.value) })}>
              <option value={0}>Cash, pay at once</option>
              {[7, 14, 30, 60].map((n) => <option key={n} value={n}>{n} days</option>)}
            </select>
          </Field>
        </div>
        <Button className="mt-3" disabled={readOnly || busy} onClick={() => void run(() => saveSupplierDetails(deps, supplier.id, d), 'Saved.')}>
          Save these details
        </Button>
      </Panel>
      <Panel title="Their bank account">
        {!isOwner ? (
          <p className="text-sm">
            {supplier.accountNoMasked ? `${supplier.bankName} ${supplier.accountNoMasked}` : 'Nothing saved.'} Only the shop owner can see it in full or change it.
          </p>
        ) : bank ? (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Bank"><input className={inputClass} maxLength={80} value={bank.bankName} onChange={(e) => setBank({ ...bank, bankName: e.target.value })} /></Field>
              <Field label="Account name"><input className={inputClass} maxLength={120} value={bank.accountName} onChange={(e) => setBank({ ...bank, accountName: e.target.value })} /></Field>
              <Field label="Account number"><input className={inputClass} maxLength={40} value={bank.accountNo} onChange={(e) => setBank({ ...bank, accountNo: e.target.value })} /></Field>
            </div>
            <Button className="mt-3" disabled={readOnly || busy} onClick={() => void run(() => saveSupplierBank(deps, supplier.id, bank), 'Bank details saved.')}>
              Save bank details
            </Button>
          </>
        ) : <p className="text-sm text-ink-2">Loading...</p>}
      </Panel>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
    </div>
  );
}
