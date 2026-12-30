import { useState } from 'react';
import { applyMemberImport, planMemberImport, type BoMember, type MemberImportPlan } from '../../services/members';
import { IMPORT_MAX_BYTES, TOO_BIG_FILE } from '../../services/itemImport';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { reasonOf } from '../errors';

export function MemberImportDialog({ existing, onClose, onApplied }: { existing: BoMember[]; onClose(): void; onApplied(): Promise<void> }) {
  const deps = useBoDeps();
  const [plan, setPlan] = useState<MemberImportPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = (a: string) => plan?.rows.filter((r) => r.action === a).length ?? 0;

  async function choose(file: File | undefined) {
    if (!file) return;
    setError(null);
    setResult(null);
    setPlan(null);
    try {
      if (!file.name.toLowerCase().endsWith('.csv')) throw new Error('Choose a .csv file');
      if (file.size > IMPORT_MAX_BYTES) throw new Error(TOO_BIG_FILE);
      // A file that is not UTF-8 leaves replacement characters, which the plan refuses.
      setPlan(planMemberImport(new TextDecoder('utf-8').decode(new Uint8Array(await file.arrayBuffer())), existing));
    } catch (e) {
      setError(reasonOf(e));
    }
  }
  async function apply() {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const r = await applyMemberImport(deps, plan);
      setResult(`Imported: ${r.created} added, ${r.updated} updated`);
      setPlan(null);
      await onApplied();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="mimport-title" className="flex max-h-full w-full max-w-3xl flex-col gap-3 overflow-auto rounded-2xl border border-line bg-surface p-5">
        <h2 id="mimport-title" className="text-lg font-bold tracking-tight">Import members</h2>
        <p className="text-sm text-ink-2">
          A CSV with the columns phone, name, and optionally email, birthday, marketing_consent, notes. Rows match by phone.
          Points, credit and tier are never changed by an import.
        </p>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
          <span>Import file</span>
          <input type="file" accept=".csv" onChange={(e) => void choose(e.target.files?.[0])} />
        </label>
        {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
        {result ? <p role="status" className="text-success">{result}</p> : null}
        {plan ? (
          <>
            <p role="status" className="text-sm">
              {count('create')} to add, {count('update')} to update, {count('unchanged')} unchanged, {count('error')} {count('error') === 1 ? 'error' : 'errors'}
            </p>
            <table className="w-full text-left text-sm">
              <thead><tr className="border-b border-line"><th className="p-1">Line</th><th className="p-1">Action</th><th className="p-1">Phone</th><th className="p-1">Name</th><th className="p-1">Notes</th></tr></thead>
              <tbody>
                {plan.rows.map((r) => (
                  <tr key={r.line} data-action={r.action} className={r.action === 'error' ? 'bg-danger/10 text-danger' : r.action === 'unchanged' ? 'text-ink-3' : ''}>
                    <td className="p-1">{r.line}</td><td className="p-1">{r.action}</td><td className="p-1">{r.phone}</td><td className="p-1">{r.name}</td><td className="p-1">{r.messages.join('. ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={!plan || !plan.ok || count('create') + count('update') === 0 || busy} onClick={() => void apply()}>
            Apply import
          </Button>
        </div>
      </div>
    </div>
  );
}
