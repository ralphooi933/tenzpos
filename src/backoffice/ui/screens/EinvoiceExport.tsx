import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRM } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { formatMytDateTime } from '../../format';
import { buildExportFiles, exportHistory, KIND_LABELS, previewExport, recordExport, sign, STATUS_LABELS, totalsOf, type ExportedPreview, type ExportLogRow, type Preview } from '../../services/einvoice';
import { useBoDeps } from '../BoDepsContext';
import { OutletPicker } from '../components/OutletPicker';
import { Panel } from '../components/Panel';
import { type Download } from '../download';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';
import { MonthField } from './EinvoiceMonth';

function Problems({ problems, onFix, onDetails }: {
  problems: Preview['problems'];
  onFix(saleId: string, receiptNo: string): void;
  onDetails(): void;
}) {
  if (problems.length === 0) return null;
  return (
    <Panel title="Fix these before exporting">
      <ul className="flex flex-col gap-1 text-sm">
        {problems.map((p, i) => (
          <li key={i} className="flex items-center justify-between gap-3">
            <span>
              <b>{p.where}</b>: {p.message}
            </span>
            {p.saleId ? (
              <Button className="text-sm" onClick={() => onFix(p.saleId!, p.where.replace(/^Receipt /, ''))}>
                Fix buyer details
              </Button>
            ) : (
              <Button className="text-sm" onClick={onDetails}>
                Fill in
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function DocumentsTable({ documents }: { documents: Preview['documents'] }) {
  return (
    <table className="w-full text-left text-sm">
      <thead>
        <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
          <th className="py-2">Number</th>
          <th>Type</th>
          <th>Buyer</th>
          <th className="text-right">Total</th>
          <th className="pl-3">Status</th>
        </tr>
      </thead>
      <tbody>
        {documents.map((d) => (
          <tr key={d.key} className="border-b border-line-soft">
            <td className="py-2 font-mono">{d.no}</td>
            <td>
              {KIND_LABELS[d.kind]}
              {d.original ? <span className="block text-xs text-ink-3">for {d.original.no}</span> : null}
              {d.kind === 'consolidated' ? <span className="block text-xs text-ink-3">{d.receipts.length} receipts</span> : null}
            </td>
            <td>{d.buyer?.name ?? 'General Public'}</td>
            <td className="text-right tabular-nums">{formatRM(sign(d) * d.payableSen)}</td>
            <td className="pl-3">
              {STATUS_LABELS[d.status]}
              {d.status === 'changed' ? (
                <span className="block text-xs text-warn">
                  {d.previousPayableSen !== d.payableSen
                    ? `was ${formatRM(sign(d) * (d.previousPayableSen ?? 0))}`
                    : 'details changed'}
                  {d.newReceipts > 0 ? `, ${d.newReceipts} new receipts` : ''}
                </span>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ExportTab({
  month, setMonth, download, onFix, onDetails,
}: {
  month: string;
  setMonth(v: string): void;
  download: Download;
  onFix(saleId: string, receiptNo: string): void;
  onDetails(): void;
}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [history, setHistory] = useState<ExportLogRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // The export recorded last, kept so that its files can be downloaded again without recording another.
  const [recorded, setRecorded] = useState<ExportedPreview | null>(null);
  const ticket = useRef(0);
  const nameOf = (id: string | null): string => (id === null ? 'All outlets' : (outlets?.nameOf(id) ?? ''));

  const reload = useCallback(async () => {
    const mine = (ticket.current += 1);
    setError(null);
    setPreview(null);
    if (!month) return;
    try {
      const [p, h] = await Promise.all([previewExport(deps, month, outletId), exportHistory(deps)]);
      if (mine !== ticket.current) return;
      setPreview(p);
      setHistory(h);
    } catch (e) {
      if (mine === ticket.current) setError(messageOf(e));
    }
  }, [deps, month, outletId]);

  useEffect(() => {
    setNote(null);
    setConfirming(false);
    setRecorded(null);
    void reload();
  }, [reload]);

  async function save(done: ExportedPreview) {
    const files = await buildExportFiles(done, new Date(done.exportedAt), nameOf);
    if ((await download(files.name, new Blob([files.zip as Uint8Array<ArrayBuffer>], { type: 'application/zip' }))) === false) {
      setNote(`${files.name} was not saved. Download it again from the list of exports.`);
      return;
    }
    setNote(
      `Exported ${done.documents.length} documents to ${files.name}.` +
        (files.tooLarge.length > 0 ? ` Too large for MyInvois: ${files.tooLarge.join(', ')}. Export one outlet at a time.` : ''),
    );
  }

  async function run(again: boolean) {
    if (!preview) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      // Built once before anything is recorded: files that cannot be made must not be logged as exported.
      await buildExportFiles(preview, deps.now(), nameOf);
      const done = await recordExport(deps, month, outletId, again);
      setRecorded(done);
      setConfirming(false);
      await reload();
      await save(done);
    } catch (e) {
      setError(messageOf(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  async function downloadAgain() {
    if (!recorded) return;
    setError(null);
    setNote(null);
    try {
      await save(recorded);
    } catch (e) {
      setError(messageOf(e));
    }
  }

  const totals = preview ? totalsOf(preview.documents) : null;
  const changed = preview?.documents.filter((d) => d.status !== 'unchanged') ?? [];
  const before = (preview?.exported.receipts ?? 0) > 0;

  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <MonthField value={month} onChange={setMonth} />
        <div className="pb-2">
          <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        </div>
      </div>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      {recorded ? (
        <div>
          <Button className="text-sm" disabled={busy} onClick={() => void downloadAgain()}>
            Download the files again
          </Button>
        </div>
      ) : null}
      {!preview && !error ? <p className="text-ink-2">Loading...</p> : null}
      {preview && totals ? (
        <>
          <Problems problems={preview.problems} onFix={onFix} onDetails={onDetails} />
          {preview.warnings.map((w) => (
            <p key={w} role="note" className="text-sm text-warn">
              {w}
            </p>
          ))}
          {preview.documents.length === 0 ? (
            <p className="text-ink-2">No sales or refunds in this month.</p>
          ) : (
            <>
              <p className="text-sm text-ink-2">
                Net total {formatRM(totals.payableSen)} (SST {formatRM(totals.sstSen)}, service charge {formatRM(totals.chargeSen)},
                rounding {formatRM(totals.roundingSen)}). The sales report shows {formatRM(preview.report.netSen)}.
              </p>
              <DocumentsTable documents={preview.documents} />
            </>
          )}
          {preview.removed.map((r) => (
            <p key={r.key} className="text-sm text-warn">
              {r.no} ({formatRM(r.payableSen)}) was exported before and is no longer part of this month.
            </p>
          ))}
          {confirming ? (
            <Panel title="Export again?">
              <p className="text-sm">
                {preview.exported.receipts} receipts here were exported before
                {preview.exported.lastAt ? `, last on ${formatMytDateTime(preview.exported.lastAt)} by ${preview.exported.lastBy}` : ''}.
                {changed.length === 0 ? ' Nothing has changed since.' : ` ${changed.length} documents are new or changed.`} Do not upload a
                document to MyInvois twice.
              </p>
              <div className="mt-3 flex gap-2">
                <Button variant="primary" disabled={busy} onClick={() => void run(true)}>
                  Export again
                </Button>
                <Button disabled={busy} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </Panel>
          ) : (
            <div>
              <Button
                variant="primary"
                disabled={busy || preview.documents.length === 0 || preview.problems.length > 0}
                onClick={() => (before ? setConfirming(true) : void run(false))}
              >
                Export files
              </Button>
            </div>
          )}
        </>
      ) : null}
      {history.length > 0 ? (
        <Panel title="Earlier exports">
          <ul className="text-sm">
            {history.map((h) => (
              <li key={h.id} className="border-b border-line-soft py-1">
                {h.month}, {nameOf(h.outletId)}: {h.documents} documents, net {formatRM(h.netSen)}. {formatMytDateTime(h.at)} by {h.by}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}
