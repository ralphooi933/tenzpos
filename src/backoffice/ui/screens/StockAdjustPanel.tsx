import { useEffect, useState, type FormEvent } from 'react';
import { formatMytDateTime } from '../../format';
import type { DeviceRow } from '../../services/devices';
import { AlreadySaved } from '../../services/saved';
import { useFormId } from '../useFormId';
import { adjustStock, loadMovements, setThreshold, STOCK_CHANGED, type MovementRow, type StockRow, stockLabel } from '../../services/stock';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { RecordedByField } from '../components/RecordedByField';
import type { OutletSet } from '../../services/outlets';
import { Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';

const CHANGE = /^[+-]?[0-9]+$/;
const COUNT = /^[0-9]+$/;

type Mode = 'change' | 'count';

function LowStockLevelForm({ variantId, threshold, busy, setBusy, onSaved }: {
  variantId: string;
  threshold: number;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onSaved(): Promise<void>;
}) {
  const deps = useBoDeps();
  const [level, setLevel] = useState(String(threshold));
  const [levelError, setLevelError] = useState<string | null>(null);

  async function saveLevel(e: FormEvent) {
    e.preventDefault();
    setLevelError(null);
    const t = level.trim();
    if (!COUNT.test(t)) return setLevelError('The low-stock level must be a whole number, 0 or more');
    setBusy(true);
    try {
      await setThreshold(deps, variantId, Number(t));
      await onSaved();
    } catch (err) {
      setLevelError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
      <form aria-label="Low-stock level form" onSubmit={(e) => void saveLevel(e)} className="mt-4 flex max-w-xl items-end gap-2">
        <Field label="Low-stock level" error={levelError}>
          <input className={inputClass} inputMode="numeric" value={level} onChange={(e) => setLevel(e.target.value)} />
        </Field>
        <Button type="submit" disabled={busy} className="text-sm">
          Save level
        </Button>
      </form>
  );
}

function RecentMovements({ moves }: { moves: MovementRow[] | null }) {
  return (
    <>
      <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-ink-3">Recent movements</h3>
      <ul aria-label="Recent movements" className="mt-1 max-h-64 overflow-auto text-sm">
        {(moves ?? []).map((m) => (
          <li key={m.id} className="flex gap-3 border-b border-line-soft py-1">
            <span className="w-40 text-ink-3">{formatMytDateTime(m.createdAt)}</span>
            <span className="w-32">{m.type}</span>
            <span className="w-12 text-right tabular-nums">{m.qty > 0 ? `+${m.qty}` : m.qty}</span>
            <span className="text-ink-2">{m.reason ?? m.supplierName ?? ''}</span>
          </li>
        ))}
        {moves !== null && moves.length === 0 ? <li className="text-ink-3">No movements yet.</li> : null}
      </ul>
    </>
  );
}

/** Adjust one variant's stock (by a change or a count), set its low-stock level and see what moved. */
export function StockAdjustPanel({
  row: shared,
  outlets,
  breakdown,
  startOutletId,
  owners,
  devices,
  onDone,
  onReload,
  onClose,
}: {
  /** The variant as the screen lists it (the shop total, or one outlet's stock). */
  row: StockRow;
  /** Set for a shop with more than one outlet: an adjustment is always for one outlet. */
  outlets: OutletSet | null;
  /** This variant's stock at each outlet. */
  breakdown: StockRow[];
  startOutletId: string | null;
  owners: Array<{ id: string; name: string }>;
  devices: DeviceRow[];
  onDone(): Promise<void>;
  onReload(): Promise<void>;
  onClose(): void;
}) {
  const deps = useBoDeps();
  const multi = outlets?.multi === true;
  const [outletId, setOutletId] = useState<string>(
    startOutletId ?? outlets?.all.find((o) => o.isDefault)?.id ?? outlets?.active[0]?.id ?? '',
  );
  // For more than one outlet, the figures below are the chosen outlet's own (what a count is checked against).
  const row: StockRow = multi ? breakdown.find((b) => b.outletId === outletId) ?? { ...shared, onHand: 0, reserved: 0, available: 0 } : shared;
  const [mode, setMode] = useState<Mode>('change');
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  const [staffId, setStaffId] = useState(owners[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moves, setMoves] = useState<MovementRow[] | null>(null);
  const [movesError, setMovesError] = useState<string | null>(null);
  const [formId, renewForm] = useFormId();
  const waiting = devices.filter((d) => (d.pendingActions ?? 0) > 0);

  useEffect(() => {
    let live = true;
    loadMovements(deps, row.variantId, 50, multi ? outletId : null)
      .then((m) => live && (setMoves(m), setMovesError(null)))
      .catch((e: unknown) => live && setMovesError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps, row.variantId, row.onHand, multi, outletId]);

  const text = qty.trim();
  const delta = mode === 'count' ? (COUNT.test(text) ? Number(text) - row.onHand : null) : CHANGE.test(text) ? Number(text) : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (text === '') return setError(mode === 'count' ? 'Enter the counted quantity' : 'Enter a quantity change');
    if (delta === null) {
      return setError(
        mode === 'count' ? 'The count must be a whole number, 0 or more' : 'The change must be a whole number, like 6 or -3',
      );
    }
    if (delta === 0) return setError('The count matches the stock on hand: nothing to adjust');
    if (reason.trim() === '') return setError('Enter a reason');
    if (multi && outletId === '') return setError('Choose the outlet this adjustment is for');
    if (staffId === '') return setError('There is no active owner to record the adjustment under');
    setBusy(true);
    try {
      await adjustStock(deps, {
        variantId: row.variantId,
        deltaQty: delta,
        reason,
        staffId,
        // "Count to" is a count against what was on screen: refuse if that has moved.
        expectedOnHand: mode === 'count' ? row.onHand : undefined,
        ...(multi ? { outletId } : {}),
        formId,
      });
      renewForm();
      await onDone();
    } catch (err) {
      setError(messageOf(err));
      if (err instanceof AlreadySaved) renewForm();
      if (messageOf(err) === STOCK_CHANGED || err instanceof AlreadySaved) await onReload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold tracking-tight">
          {stockLabel(row)} <span className="text-sm font-normal text-ink-3">{row.sku}</span>
        </h2>
        <Button onClick={onClose} className="text-sm">
          Close
        </Button>
      </div>
      <p className="mt-1 text-sm text-ink-2">On hand {row.onHand}, reserved {row.reserved}, available {row.available}.</p>

      <form aria-label="Adjust stock form" onSubmit={(e) => void submit(e)} className="mt-3 grid max-w-xl grid-cols-2 gap-3">
        {multi ? (
          <div className="col-span-2">
            <OutletPicker
              outlets={outlets}
              value={outletId}
              allLabel={null}
              label="Adjust stock at"
              onChange={(id) => {
                setOutletId(id ?? '');
                setQty('');
              }}
            />
          </div>
        ) : null}
        <fieldset className="col-span-2 flex gap-4 text-sm">
          <legend className="sr-only">How to adjust</legend>
          <label className="flex items-center gap-1">
            <input type="radio" className="size-5" name="mode" checked={mode === 'change'} onChange={() => { setMode('change'); setQty(''); }} />
            Change by
          </label>
          <label className="flex items-center gap-1">
            <input type="radio" className="size-5" name="mode" checked={mode === 'count'} onChange={() => { setMode('count'); setQty(''); }} />
            Count to
          </label>
        </fieldset>
        {mode === 'count' && waiting.length > 0 ? (
          <p role="status" className="col-span-2 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn ring-1 ring-warn/40">
            {`Some tablets have changes waiting to sync (${waiting.map((d) => `${d.deviceId} (${d.pendingActions})`).join(', ')}). Sales not yet synced are missing from On hand, so the count may be off. Open each tablet and tap Sync now first.`}
          </p>
        ) : null}
        <Field label={mode === 'count' ? 'Counted quantity' : 'Quantity change'}>
          <input className={inputClass} inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} />
        </Field>
        <div className="self-end pb-2 text-sm text-ink-2">
          {delta !== null && delta !== 0 ? `Change: ${delta > 0 ? '+' : ''}${delta}` : ''}
        </div>
        <div className="col-span-2">
          <Field label="Reason">
            <input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
        <RecordedByField owners={owners} value={staffId} onChange={setStaffId} />
        <div className="col-span-2 flex items-center gap-2">
          <Button variant="primary" type="submit" disabled={busy} className="text-sm">
            Save adjustment
          </Button>
        </div>
        {error ? (
          <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
            {error}
          </p>
        ) : null}
      </form>

      <LowStockLevelForm variantId={row.variantId} threshold={row.threshold} busy={busy} setBusy={setBusy} onSaved={onReload} />
      {movesError ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{movesError}</p> : null}
      <RecentMovements moves={moves} />
    </div>
  );
}
