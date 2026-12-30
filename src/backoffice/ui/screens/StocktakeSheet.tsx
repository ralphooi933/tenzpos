import { useCallback, useEffect, useRef, useState } from 'react';
import { canCountStocktake, parseCountQty, STOCKTAKE_STATUS_LABELS } from '../../../domain/transfers';
import { Button, errorBoxClass } from '../../../ui';
import { formatMytDateTime } from '../../format';
import { listDevices, type DeviceRow } from '../../services/devices';
import { buildStocktakeWorkbook, cancelStocktake, loadStocktake, postStocktake, saveCounts, stocktakeExportFileName, type PostResult, type StocktakeDetail, type StocktakeLine } from '../../services/stocktake';
import { useBoDeps } from '../BoDepsContext';
import { type Download } from '../download';
import { reasonOf } from '../errors';
import { CountTable, PostedSummary, PrintableCountSheet, Review } from './StocktakeViews';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type Mode = 'count' | 'review' | 'print';

export function Sheet({ id, download, print, onBack }: { id: string; download: Download; print: () => void; onBack: () => void }) {
  const deps = useBoDeps();
  const [detail, setDetail] = useState<StocktakeDetail | null>(null);
  const [mode, setMode] = useState<Mode>('count');
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [posted, setPosted] = useState<PostResult | null>(null);
  const postRequest = useRef<string | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [unchecked, setUnchecked] = useState(false);
  useEffect(() => {
    // A warning only: counting goes on, but the person is told when it could not be checked.
    listDevices(deps).then(
      (d) => {
        setDevices(d);
        setUnchecked(false);
      },
      () => setUnchecked(true),
    );
  }, [deps, mode]);

  const load = useCallback(
    async (reveal: boolean) => {
      const d = await loadStocktake(deps, id, reveal);
      setDetail(d);
      setTexts(Object.fromEntries(d.lines.map((l) => [l.id, l.countedQty === null ? '' : String(l.countedQty)])));
      return d;
    },
    [deps, id],
  );
  useEffect(() => {
    load(false).catch((e: unknown) => setError(reasonOf(e)));
  }, [load]);

  /** The lines whose box differs from what the server holds. A box nobody has typed in stays uncounted. */
  function pending(d: StocktakeDetail): { counts: Array<{ lineId: string; countedQty: number | null }>; bad: StocktakeLine | null } {
    const counts: Array<{ lineId: string; countedQty: number | null }> = [];
    for (const l of d.lines) {
      const text = texts[l.id] ?? '';
      const qty = parseCountQty(text, l.soldBy);
      if (text.trim() !== '' && qty === null) return { counts, bad: l };
      if (qty !== l.countedQty) counts.push({ lineId: l.id, countedQty: qty });
    }
    return { counts, bad: null };
  }

  async function saveAll(): Promise<boolean> {
    if (!detail) return false;
    const { counts, bad } = pending(detail);
    if (bad) {
      setError(`Check the count of ${bad.description}`);
      return false;
    }
    if (counts.length === 0) return true;
    setBusy(true);
    try {
      await saveCounts(deps, id, counts);
      await load(false);
      return true;
    } catch (e) {
      setError(reasonOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveClicked() {
    setError(null);
    setNote(null);
    if (await saveAll()) setNote('Counts saved. You can carry on later, or someone else can.');
  }

  async function review() {
    setError(null);
    if (!(await saveAll())) return;
    try {
      await load(true);
      setConfirmed(false);
      postRequest.current = null;
      setMode('review');
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  async function post() {
    if (!detail) return;
    setError(null);
    setBusy(true);
    postRequest.current ??= deps.newId();
    try {
      setPosted(await postStocktake(deps, id, detail.version, postRequest.current));
      await load(false);
      setMode('count');
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setError(null);
    setBusy(true);
    try {
      await cancelStocktake(deps, id);
      await load(false);
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function exportExcel() {
    if (!detail) return;
    setError(null);
    setNote(null);
    try {
      const bytes = await buildStocktakeWorkbook(detail);
      const name = stocktakeExportFileName(detail.label);
      if ((await download(name, new Blob([bytes as BlobPart], { type: XLSX_TYPE }))) === false) return;
      setNote(`Downloaded ${name}.`);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  if (!detail) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const editable = canCountStocktake(detail.status);

  if (mode === 'print') return <PrintableCountSheet detail={detail} print={print} onClose={() => setMode('count')} />;

  const s = detail.summary;
  // Tablets of this outlet that may still hold sales the count does not know about.
  const waiting = devices.filter(
    (d) =>
      d.role !== 'kitchen' && d.revokedAt === null && (d.outletId === undefined || d.outletId === detail.outletId) &&
      ((d.pendingActions ?? 0) > 0 || d.reportedAt === null || deps.now().getTime() - Date.parse(d.reportedAt) > 60 * 60_000),
  );
  return (
    <section>
      <div className="flex items-center gap-3">
        <Button onClick={onBack}>Back to stock-takes</Button>
        <h1 className="text-[26px] font-[750] tracking-tight">{detail.label}</h1>
        <span className="rounded-full border border-line px-3 py-1 text-sm">{STOCKTAKE_STATUS_LABELS[detail.status]}</span>
        {detail.blind ? <span className="rounded-full border border-line px-3 py-1 text-sm">Blind count</span> : null}
      </div>
      <p className="mt-2 text-sm text-ink-2">
        {detail.outletName} / {detail.scopeLabel} / Created {formatMytDateTime(detail.createdAt)} by {detail.createdByLabel}
        {detail.postedAt ? ` / Posted ${formatMytDateTime(detail.postedAt)} by ${detail.postedByLabel}` : ''}
      </p>
      {detail.remark ? <p className="mt-1 text-sm">Remark: {detail.remark}</p> : null}
      <p className="mt-1 text-sm text-ink-2">{s.counted} of {s.lines} items counted, {s.uncounted} not counted yet.</p>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {note ? <p role="status" className="mt-2 text-sm text-ink-2">{note}</p> : null}
      {posted ? <PostedSummary result={posted} /> : null}
      {editable && unchecked ? (
        <p role="status" className="mt-2 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn ring-1 ring-warn/40">
          Could not check whether the tablets have synced. Open each tablet and tap Sync now before you post.
        </p>
      ) : null}
      {editable && waiting.length > 0 ? (
        <p role="status" className="mt-2 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn ring-1 ring-warn/40">
          {`Some tablets have not synced in the last hour or still have sales to send (${waiting.map((d) => d.deviceId).join(', ')}). Those sales are missing from the expected figures. Open each tablet and tap Sync now before you post.`}
        </p>
      ) : null}

      {mode === 'review' ? (
        <Review detail={detail} confirmed={confirmed} onConfirm={setConfirmed} busy={busy} onPost={() => void post()} onBack={() => setMode('count')} />
      ) : (
        <>
          <CountTable detail={detail} editable={editable} texts={texts} onText={(lineId, text) => setTexts((t) => ({ ...t, [lineId]: text }))} />
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {editable ? <Button disabled={busy} onClick={() => void saveClicked()}>Save counts</Button> : null}
            {editable ? <Button variant="primary" disabled={busy} onClick={() => void review()}>Review and post</Button> : null}
            {editable ? <Button disabled={busy} onClick={() => void cancel()}>Cancel stock-take</Button> : null}
            <Button onClick={() => setMode('print')}>Print count sheet</Button>
            <Button onClick={() => void exportExcel()}>Export to Excel</Button>
          </div>
        </>
      )}
    </section>
  );
}
