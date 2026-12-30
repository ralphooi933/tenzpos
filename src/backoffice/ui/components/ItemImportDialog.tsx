import { useState } from 'react';
import { formatRM } from '../../../domain/money';
import {
  applyItemImport,
  buildImportTemplate,
  parseImportFile,
  planItemImport,
  IMPORT_MAX_BYTES,
  TOO_BIG_FILE,
  type ImportPlan,
} from '../../services/itemImport';
import { loadCatalog } from '../../services/catalog';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Choose an Excel or CSV file, see what it would do row by row, then apply it. Nothing is applied while any row is an error. */
export function ItemImportDialog({
  onClose,
  onApplied,
  download = downloadBlob,
}: {
  onClose(): void;
  onApplied(): void | Promise<void>;
  download?: Download;
}) {
  const deps = useBoDeps();
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function choose(file: File | undefined) {
    if (!file) return;
    setError(null);
    setResult(null);
    setPlan(null);
    try {
      // Refused before it is read into memory.
      if (file.size > IMPORT_MAX_BYTES) throw new Error(TOO_BIG_FILE);
      const rows = await parseImportFile({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      setPlan(planItemImport(rows, await loadCatalog(deps)));
    } catch (e) {
      setError(messageOf(e));
    }
  }

  const count = (a: string) => plan?.rows.filter((r) => r.action === a).length ?? 0;
  const changes = count('create') + count('update');

  async function apply() {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const r = await applyItemImport(deps, plan);
      setResult(`Imported: ${r.created} created, ${r.updated} updated`);
      setPlan(null);
      await onApplied();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="import-title" className="flex max-h-full w-full max-w-5xl flex-col gap-3 overflow-auto rounded-2xl border border-line bg-surface p-5">
        <h2 id="import-title" className="text-lg font-bold tracking-tight">
          Import items
        </h2>
        <p className="text-sm text-ink-2">
          One row per variant. Rows match by SKU; a blank SKU on a new row gets one made up. An existing variant keeps its item and
          category, and items missing from the file are left alone. A blank clearance price changes nothing.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
            <span>Import file</span>
            <input type="file" accept=".xlsx,.csv" onChange={(e) => void choose(e.target.files?.[0])} />
          </label>
          <Button
            onClick={() =>
              void buildImportTemplate()
                .then((bytes) => download('item-import-template.xlsx', new Blob([bytes as BlobPart], { type: XLSX_TYPE })))
                .catch((e: unknown) => setError(messageOf(e)))
            }
          >
            Download template
          </Button>
        </div>
        {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
        {result ? <p role="status" className="text-success">{result}</p> : null}
        {plan ? (
          <>
            <p role="status" className="text-sm">
              {count('create')} to create, {count('update')} to update, {count('unchanged')} unchanged,{' '}
              {count('error')} {count('error') === 1 ? 'error' : 'errors'}
            </p>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line">
                  <th className="p-1">Line</th>
                  <th className="p-1">Action</th>
                  <th className="p-1">SKU</th>
                  <th className="p-1">Item</th>
                  <th className="p-1">Variant</th>
                  <th className="p-1">Price</th>
                  <th className="p-1">Notes</th>
                </tr>
              </thead>
              <tbody>
                {plan.rows.map((r) => (
                  <tr
                    key={r.line}
                    data-action={r.action}
                    className={r.action === 'error' ? 'bg-danger/10 text-danger' : r.action === 'unchanged' ? 'text-ink-3' : ''}
                  >
                    <td className="p-1">{r.line}</td>
                    <td className="p-1">{r.action}</td>
                    <td className="p-1">{r.sku}</td>
                    <td className="p-1">{r.item}</td>
                    <td className="p-1">{r.variant}</td>
                    <td className="p-1">{r.action === 'error' ? '' : formatRM(r.priceSen)}</td>
                    <td className="p-1">{r.messages.join('. ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={!plan || !plan.ok || changes === 0 || busy} onClick={() => void apply()}>
            Apply import
          </Button>
        </div>
      </div>
    </div>
  );
}
