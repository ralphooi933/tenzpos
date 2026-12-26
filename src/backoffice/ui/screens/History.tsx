import { formatDateDMY } from '../../../domain/time';
import { useCallback, useEffect, useState } from 'react';
import { listStaff } from '../../services/staff';
import {
  buildWorkbook,
  exportedRangesThisSession,
  exportFileName,
  loadExportData,
  noteExcelExport,
  type ExportRange,
} from '../../services/exportData';
import {
  confirmationText,
  deleteHistory,
  EXPORT_FIRST,
  isRealDate,
  latestPurgeDate,
  loadHistoryScope,
  rangesCover,
  shiftDay,
  type HistoryScope,
} from '../../services/history';
import { useBoDeps } from '../BoDepsContext';
import { isNative } from '../../../counter/native/platform';
import { formatMytDateTime } from '../../format';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { downloadBlob, type Download } from '../download';
import { Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BAD_DATE = 'Choose a date before today';

const show = formatDateDMY;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The owner's deliberate deletion of old history. Nothing is deleted without an Excel
 * export of the days made in this session, the owner PIN, the typed confirmation and every tablet
 * reporting that it has nothing left to sync. Stock on hand never changes.
 */
export function History({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const [date, setDate] = useState('');
  const [scope, setScope] = useState<HistoryScope | null>(null);
  const [ownerId, setOwnerId] = useState('');
  const [pin, setPin] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  // Bumped after an export so the "exported" check below is read again.
  const [exports, setExports] = useState(0);

  const looksLikeDate = date.length >= 10;
  const validDate = isRealDate(date) && date <= latestPurgeDate(deps.now());

  const reload = useCallback(async () => {
    if (validDate) setScope(await loadHistoryScope(deps, date));
  }, [deps, date, validDate]);

  useEffect(() => {
    let live = true;
    listStaff(deps)
      .then((rows) => live && setOwnerId(rows.find((r) => r.role === 'owner' && r.active)?.id ?? ''))
      .catch((e) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps]);

  useEffect(() => {
    let live = true;
    setScope(null);
    if (validDate) {
      loadHistoryScope(deps, date)
        .then((s) => live && setScope(s))
        .catch((e) => live && setError(messageOf(e)));
    }
    return () => {
      live = false;
    };
  }, [deps, date, validDate]);

  const range: ExportRange | null =
    validDate && scope?.earliestSaleDate && scope.earliestSaleDate <= shiftDay(date, -1)
      ? { from: scope.earliestSaleDate, to: shiftDay(date, -1) }
      : null;
  const covered = exports >= 0 && (range === null || rangesCover(exportedRangesThisSession(), range.from, range.to));
  const blockers = (scope?.blockers ?? []).filter((b) => b !== BAD_DATE);
  // In the Android app an older tablet counts picking a share target as saved, even if nothing was saved there.
  const [seen, setSeen] = useState(false);
  const mustLook = isNative() && range !== null;
  const textOk = validDate && typed === confirmationText(date);
  const ready =
    validDate && scope !== null && blockers.length === 0 && covered && (!mustLook || seen) && textOk && /^[0-9]{6}$/.test(pin) && ownerId !== '' && !busy;

  async function exportRange() {
    if (!range) return;
    setBusy(true);
    setError(null);
    try {
      const data = await loadExportData(deps, range);
      const blob = new Blob([(await buildWorkbook(data)) as BlobPart], { type: XLSX_TYPE });
      // Deleting unlocks only when the file really left the app: a cancelled share does not count.
      if ((await download(exportFileName(range, 'xlsx'), blob)) === false) {
        setError('The Excel file was not saved or shared, so nothing can be deleted yet. Export again.');
        return;
      }
      noteExcelExport(range);
      setExports((n) => n + 1);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const { counts } = await deleteHistory(deps, {
        beforeDate: date,
        ownerPin: pin,
        typedConfirmation: typed,
        staffId: ownerId,
        exportedRanges: exportedRangesThisSession(),
      });
      setResult(
        `Deleted ${plural(counts.sales ?? 0, 'sale')}, ${plural(counts.refunds ?? 0, 'refund')}, ` +
          `${plural(counts.shifts ?? 0, 'shift')} and ${plural(counts.stock_movements ?? 0, 'stock movement')} ` +
          `before ${show(date)}. Stock on hand is unchanged.`,
      );
      setPin('');
      setTyped('');
      await deps.solo?.compact?.().catch(() => undefined);
      await reload();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex max-w-3xl flex-col gap-4">
      <h1 className="text-[26px] font-[750] tracking-tight">Delete history</h1>
      <p className="text-sm text-ink-2">
        Business records must usually be kept for 7 years: export them first. If bookkeeping is on, its entries stay; only the
        sales behind them are deleted.
      </p>
      <p className="text-ink-2">
        Sales history is kept until you delete it here. This removes sales, refunds, closed shifts and stock movements from before the date
        you choose, on the server and then on every tablet. It cannot be undone. Open pre-orders and their payments, sales refunded on or
        after that date, your catalog, staff and settings are kept, and stock on hand does not change.
      </p>

      <Field label="Delete everything before" error={looksLikeDate && !validDate ? BAD_DATE : null}>
        <DateField className={dateBoxClass} value={date} onChange={setDate} />
      </Field>

      {scope ? (
        <div className="rounded-2xl border border-line bg-surface p-4">
          <p>
            {plural(scope.salesToDelete, 'sale')} will be deleted
            {scope.earliestSaleDate ? `, from ${show(scope.earliestSaleDate)}` : ''}.
          </p>
          <p className="mt-2 text-ink-2">
            Open the tablet and tap Sync now first. Each tablet must have reported within the last 15 minutes with nothing waiting.
          </p>
          <ul aria-label="Tablets" className="mt-1 list-disc pl-5 text-sm text-ink-2">
            {scope.devices
              .filter((d) => d.revokedAt === null)
              .map((d) => (
                <li key={d.deviceId}>
                  Tablet {d.deviceId}: {d.reportedAt === null ? 'never reported' : `last reported ${formatMytDateTime(d.reportedAt)}`}
                </li>
              ))}
          </ul>
          {blockers.length > 0 ? (
            <ul className="mt-2 list-disc pl-5 text-danger">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-success">Every tablet has reported that nothing is waiting to sync.</p>
          )}
        </div>
      ) : null}

      {range ? (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface p-4">
          <p>
            Export {show(range.from)} to {show(range.to)} first.
          </p>
          <Button disabled={busy} onClick={() => void exportRange()} className="text-sm">
            Export to Excel
          </Button>
          {covered ? <span className="text-success">Exported in this session.</span> : <span className="text-danger">{EXPORT_FIRST}</span>}
          {covered && mustLook ? (
            <label className="flex basis-full items-center gap-2 text-sm font-medium">
              <input type="checkbox" className="size-5" checked={seen} onChange={(e) => setSeen(e.target.checked)} />
              I have opened the Excel file and it is really there
            </label>
          ) : null}
        </div>
      ) : null}

      <Field label="Owner PIN">
        <input
          className={inputClass}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value)}
        />
      </Field>
      <Field label="Type to confirm">
        <input className={inputClass} autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </Field>
      {validDate ? (
        <p className="text-sm text-ink-2">
          Type exactly <code className="rounded bg-raised px-1">{confirmationText(date)}</code>.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className={errorBoxClass}>
          {error}
        </p>
      ) : null}
      {result ? (
        <p role="status" className="rounded-xl bg-success/10 px-3 py-2 text-success ring-1 ring-success/40">
          {result}
        </p>
      ) : null}

      <div>
        <Button variant="danger" disabled={!ready} onClick={() => void remove()} className="text-sm">
          Delete history
        </Button>
      </div>
    </section>
  );
}
