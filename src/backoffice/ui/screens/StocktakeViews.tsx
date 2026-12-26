import { formatRM } from '../../../domain/money';
import { formatTransferQty, formatVariance, formatVarianceSen } from '../../../domain/transfers';
import { qtyHint } from '../../../domain/purchasing';
import { Button } from '../../../ui';
import { type PostResult, type StocktakeDetail } from '../../services/stocktake';
import { inputClass } from '../components/Field';
import { showDay } from './showDay';

export function PrintableCountSheet({ detail, print, onClose }: { detail: StocktakeDetail; print: () => void; onClose: () => void }) {
  return (
    <section aria-label="Printable count sheet" className="print-area max-w-3xl bg-[#ffffff] p-6 text-[#000000]">
      <div className="print:hidden mb-4 flex gap-3">
        <Button variant="primary" onClick={print}>Print</Button>
        <Button onClick={onClose}>Back to the stock-take</Button>
      </div>
      <h1 className="text-2xl font-bold">Count sheet {detail.label}</h1>
      <p className="mt-1">{detail.outletName} / {detail.scopeLabel} / {showDay(detail.createdAt)}</p>
      <table className="mt-4 w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-[#000000]">
            <th className="py-1">Item</th><th>Category</th>{detail.hidden ? null : <th className="text-right">System</th>}<th className="w-32 text-right">Counted</th>
          </tr>
        </thead>
        <tbody>
          {detail.lines.map((l) => (
            <tr key={l.id} className="border-b border-[#cccccc]">
              <td className="py-2">{l.description}</td><td>{l.category}</td>
              {detail.hidden ? null : <td className="text-right">{l.expectedQty === null ? '' : formatTransferQty(l.expectedQty, l.soldBy)}</td>}
              <td className="text-right">{l.soldBy === 'unit' ? '' : 'g'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** One row per item; a box to type the count in while the sheet is open. */
export function CountTable({ detail, editable, texts, onText }: {
  detail: StocktakeDetail;
  editable: boolean;
  texts: Record<string, string>;
  onText: (lineId: string, text: string) => void;
}) {
  return (
    <table className="mt-4 w-full max-w-5xl text-left text-sm">
      <thead>
        <tr className="border-b border-line text-ink-2">
          <th className="py-2">Item</th><th>Category</th>
          {detail.hidden ? null : <th className="text-right">System</th>}
          <th>Counted</th>
          {detail.hidden ? null : <th className="text-right">Variance</th>}
        </tr>
      </thead>
      <tbody>
        {detail.lines.map((l) => (
          <tr key={l.id} className="border-b border-line align-top">
            <td className="py-2 font-medium">{l.description}</td>
            <td>{l.category}</td>
            {detail.hidden ? null : <td className="text-right">{l.expectedQty === null ? '' : formatTransferQty(l.expectedQty, l.soldBy)}</td>}
            <td>
              {editable ? (
                <input
                  aria-label={`Counted: ${l.description}`}
                  className={`${inputClass} w-32`}
                  placeholder={qtyHint(l.soldBy)}
                  value={texts[l.id] ?? ''}
                  onChange={(e) => onText(l.id, e.target.value)}
                />
              ) : l.countedQty === null ? <span className="text-ink-3">not counted</span> : formatTransferQty(l.countedQty, l.soldBy)}
            </td>
            {detail.hidden ? null : <td className="text-right">{l.varianceQty === null ? '' : formatVariance(l.varianceQty, l.soldBy)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PostedSummary({ result }: { result: PostResult }) {
  return (
    <div role="status" className="mt-3 max-w-3xl rounded-xl border border-line p-3 text-sm">
      <p className="font-semibold">
        Posted: {result.adjusted} adjustments, variance {formatVarianceSen(result.varianceSen)} (gain {formatRM(result.gainSen)}, loss {formatRM(result.lossSen)}).
      </p>
      {result.uncounted.length > 0 ? <p className="mt-1">Not counted, left as they were: {result.uncounted.map((u) => u.description).join(', ')}.</p> : null}
    </div>
  );
}

export function Review({ detail, confirmed, onConfirm, busy, onPost, onBack }: {
  detail: StocktakeDetail;
  confirmed: boolean;
  onConfirm: (v: boolean) => void;
  busy: boolean;
  onPost: () => void;
  onBack: () => void;
}) {
  const s = detail.summary;
  const counted = detail.lines.filter((l) => l.countedQty !== null);
  const uncounted = detail.lines.filter((l) => l.countedQty === null);
  return (
    <div aria-label="Review the stock-take" className="mt-4 max-w-4xl rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Review the variance</h2>
      <p className="mt-1 text-sm">
        Total variance <strong>{formatVarianceSen(s.varianceSen ?? 0)}</strong> at cost: gain {formatRM(s.gainSen ?? 0)}, loss {formatRM(s.lossSen ?? 0)}.
        {' '}{s.matching ?? 0} match, {s.over ?? 0} over, {s.under ?? 0} short.
      </p>
      <table className="mt-2 w-full text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th className="text-right">System</th><th className="text-right">Counted</th><th className="text-right">Variance</th><th className="text-right">Value</th></tr></thead>
        <tbody>
          {counted.map((l) => (
            <tr key={l.id} className="border-b border-line">
              <td className="py-2 font-medium">{l.description}</td>
              <td className="text-right">{l.expectedQty === null ? '' : formatTransferQty(l.expectedQty, l.soldBy)}</td>
              <td className="text-right">{formatTransferQty(l.countedQty ?? 0, l.soldBy)}</td>
              <td className="text-right">{l.varianceQty === null ? '' : formatVariance(l.varianceQty, l.soldBy)}</td>
              <td className="text-right">{l.varianceSen === null ? '' : formatVarianceSen(l.varianceSen)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {uncounted.length > 0 ? (
        <p className="mt-3 text-sm">
          <strong>{uncounted.length} items were not counted</strong> and will be left alone, not set to zero: {uncounted.map((l) => l.description).join(', ')}.
        </p>
      ) : null}
      <label className="mt-3 flex min-h-12 items-center gap-3 text-sm font-medium">
        <input type="checkbox" className="size-5" checked={confirmed} onChange={(e) => onConfirm(e.target.checked)} />
        I confirm this variance and want to adjust the stock
      </label>
      <div className="mt-2 flex items-center gap-3">
        <Button variant="primary" disabled={busy || !confirmed} onClick={onPost}>Post stock-take</Button>
        <Button onClick={onBack}>Back to counting</Button>
      </div>
    </div>
  );
}
