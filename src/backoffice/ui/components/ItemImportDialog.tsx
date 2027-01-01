import { useState, type ReactNode } from 'react';
import { formatRM } from '../../../domain/money';
import {
  applyItemImport,
  buildImportTemplate,
  buildSimpleTemplate,
  parseImportFile,
  planItemImport,
  IMPORT_MAX_BYTES,
  TOO_BIG_FILE,
  type ImportPlan,
  type ImportPlanRow,
} from '../../services/itemImport';
import { loadCatalog } from '../../services/catalog';
import { Button, errorBoxClass, Icon } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const WORDS: Record<ImportPlanRow['action'], string> = { create: 'New', update: 'Change', unchanged: 'Same as now', error: 'Needs fixing' };

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full border-2 border-live font-bold text-live">{n}</span>
      <div className="min-w-0 flex-1 space-y-2 pt-1">
        <h3 className="font-bold">{title}</h3>
        {children}
      </div>
    </li>
  );
}

/** Get the sheet, fill it in, upload it, look at what it would do, then save. Nothing is saved while any row needs fixing. */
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

  async function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    // Choosing the same file again, after fixing it, reads it again.
    input.value = '';
    if (!file) return;
    setError(null);
    setResult(null);
    setPlan(null);
    try {
      // Refused before it is read into memory.
      if (file.size > IMPORT_MAX_BYTES) throw new Error(TOO_BIG_FILE);
      const rows = await parseImportFile({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      if (rows.length === 0) throw new Error('That sheet has no items yet. Fill in the first sheet, one item on each line, then upload it again.');
      setPlan(planItemImport(rows, await loadCatalog(deps)));
    } catch (e) {
      setError(messageOf(e));
    }
  }

  const count = (a: string) => plan?.rows.filter((r) => r.action === a).length ?? 0;
  const changes = count('create') + count('update');
  const wrong = count('error');

  async function apply() {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const r = await applyItemImport(deps, plan);
      setResult(`Saved: ${r.created} new, ${r.updated} changed`);
      setPlan(null);
      await onApplied();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const get = (build: () => Promise<Uint8Array>, name: string) =>
    void build()
      .then((bytes) => download(name, new Blob([bytes as BlobPart], { type: XLSX_TYPE })))
      .catch((e: unknown) => setError(messageOf(e)));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="import-title" className="flex max-h-full w-full max-w-3xl flex-col gap-4 overflow-auto rounded-2xl border border-line bg-surface p-5">
        <h2 id="import-title" className="text-2xl font-bold tracking-tight">
          Upload my menu
        </h2>
        <ol className="space-y-5">
          <Step n={1} title="Get the empty sheet">
            <Button onClick={() => get(buildSimpleTemplate, 'my-menu.xlsx')}>
              <Icon name="download" className="mr-2 inline-block h-5 w-5 align-middle" />
              Download the sheet
            </Button>
          </Step>
          <Step n={2} title="Fill it in with Excel or Google Sheets, then save it">
            <p className="text-ink-2">One item on each line. An item with two sizes takes two lines. Leave the size and cost empty if you do not need them.</p>
            <div className="overflow-x-auto rounded-xl border border-line">
              <table aria-label="Example" className="w-full text-left text-sm">
                <thead className="bg-raised">
                  <tr>{['Category', 'Item', 'Size', 'Price', 'Cost'].map((h) => <th key={h} className="px-3 py-1.5 font-semibold">{h}</th>)}</tr>
                </thead>
                <tbody>
                  {[['Drinks', 'Coffee', 'Small', '4.00', '1.20'], ['Drinks', 'Coffee', 'Large', '5.50', '1.60'], ['Food', 'Nasi lemak', '', '6.50', '']].map((r) => (
                    <tr key={r.join()} className="border-t border-line-soft">{r.map((c, i) => <td key={i} className="px-3 py-1.5">{c}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Step>
          <Step n={3} title="Upload it">
            <label className="flex min-h-14 cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-live px-4 font-semibold hover:bg-raised focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-live">
              <Icon name="upload" className="h-5 w-5 text-live" />
              <span>Choose my file</span>
              <input type="file" accept=".xlsx,.csv" className="sr-only" onChange={(e) => void choose(e.target)} />
            </label>
          </Step>
        </ol>
        {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
        {result ? <p role="status" className="text-lg font-semibold text-success">{result}</p> : null}
        {plan ? (
          <section aria-label="Check before saving" className="space-y-2">
            <h3 className="text-lg font-bold">Check before saving</h3>
            <p role="status">
              {[`${count('create')} new`, `${count('update')} to change`, `${count('unchanged')} the same as now`, `${wrong} to fix`].join(', ')}.
              {wrong > 0 ? ' Fix the red lines in your file, save it, then choose it again. Nothing is saved yet.' : ''}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line">
                    {['Line', '', 'Category', 'Item', 'Size', 'Price', 'Notes'].map((h, i) => <th key={i} className="p-1.5">{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {plan.rows.map((r) => (
                    <tr
                      key={r.line}
                      data-action={r.action}
                      className={r.action === 'error' ? 'bg-danger/10 text-danger' : r.action === 'unchanged' ? 'text-ink-3' : ''}
                    >
                      <td className="p-1.5">{r.line}</td>
                      <td className="p-1.5 font-semibold">{WORDS[r.action]}</td>
                      <td className="p-1.5">{r.category}</td>
                      <td className="p-1.5">{r.item}</td>
                      <td className="p-1.5">{r.variant === r.item ? '' : r.variant}</td>
                      <td className="p-1.5 tabular-nums">{r.action === 'error' ? '' : formatRM(r.priceSen)}</td>
                      <td className="p-1.5">{r.messages.join('. ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
        <details className="text-sm text-ink-2">
          <summary className="min-h-11 cursor-pointer py-2 font-semibold">More: codes, clearance prices and items sold by weight</summary>
          <p className="mb-2">
            The full sheet has every column. With its SKU column a line is matched by the code; a new line without one gets one made up.
            Uploading never removes an item, and an item you already have keeps its category.
          </p>
          <Button onClick={() => get(buildImportTemplate, 'item-import-template.xlsx')}>Download the full sheet</Button>
        </details>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{result ? 'Done' : 'Close'}</Button>
          <Button
            variant="primary"
            disabled={!plan || !plan.ok || changes === 0 || busy}
            className={plan?.ok && changes > 0 && !busy ? 'guide-here' : ''}
            onClick={() => void apply()}
          >
            Save to my menu
          </Button>
        </div>
      </div>
    </div>
  );
}
