import { Button } from '../../../ui';
import type { ApInfo } from '../../services/ap';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { money } from './common';

export interface Line { accountId: string; amountSen: number | null; description: string }

/** Goods are told apart by whether the app already counted them in, so that they are never counted twice. */
const GOODS: Record<string, string> = {
  grni: 'Goods already received in the app',
  stock_bought: 'Goods not received in the app',
  stock_adjust: 'Goods sent back, or a price difference',
};

/** What the bill was for: one line, or several with their amounts. */
export function BillLines({ info, lines, split, matched, total, deliveriesSen, linesSen, onLine, onRemove, onSplit }: {
  info: ApInfo;
  lines: Line[];
  split: boolean;
  /** Deliveries are ticked: the lines are only for what else is on the bill. */
  matched: boolean;
  total: number | null;
  deliveriesSen: number;
  linesSen: number;
  onLine(i: number, patch: Partial<Line>): void;
  onRemove(i: number): void;
  onSplit(): void;
}) {
  // The three about goods first: they are what most bills are for.
  const choices = [...info.accounts].sort((a, b) => Number((b.systemKey ?? '') in GOODS) - Number((a.systemKey ?? '') in GOODS));
  return (
    <Panel title="What was it for?">
      {matched && !split ? (
        <p className="text-sm">The deliveries come to {money(deliveriesSen)}. Add a line only for something else on the bill, such as transport.</p>
      ) : null}
      {lines.map((l, i) => (
        <div key={i} className="mt-2 grid items-end gap-2 sm:grid-cols-3">
          <Field label={`For what${lines.length > 1 ? ` (${i + 1})` : ''}`}>
            <select className={inputClass} value={l.accountId} onChange={(e) => onLine(i, { accountId: e.target.value })}>
              <option value="">Choose</option>
              {choices.map((a) => (
                <option key={a.id} value={a.id}>{GOODS[a.systemKey ?? ''] ?? a.name}</option>
              ))}
            </select>
          </Field>
          {split || matched ? <MoneyInput label={`Amount${lines.length > 1 ? ` (${i + 1})` : ''}`} value={l.amountSen} onChange={(amountSen) => onLine(i, { amountSen })} /> : null}
          {lines.length > 1 ? <Button onClick={() => onRemove(i)}>Remove</Button> : null}
        </div>
      ))}
      <Button className="mt-2" onClick={onSplit}>
        Split over more than one
      </Button>
      {(split || matched) && total !== null ? (
        <p className="mt-2 text-sm">
          {matched ? `Deliveries ${money(deliveriesSen)} and other lines ${money(linesSen)}. Difference from the total: ${money(total - deliveriesSen - linesSen)}.`
            : `Lines add up to ${money(linesSen)} of ${money(total)}.`}
        </p>
      ) : null}
    </Panel>
  );
}
