import type { Dispatch, SetStateAction } from 'react';
import { formatDateDMY } from '../../../domain';
import type { Delivery } from '../../services/ap';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { money } from './common';

/** What the bill says about one ordered item: the quantity as typed, and the price of one. */
export interface Item { qty: string; cost: number | null }

export interface Goods { description: string; received: number; cost: number; ordered: number; orderCost: number }

/** One row per ordered item over the chosen deliveries; the cost is the average of what arrived. */
export function goodsReceived(picked: Delivery[]): Map<string, Goods> {
  const goods = new Map<string, Goods>();
  for (const d of picked) {
    for (const l of d.lines) {
      const g = goods.get(l.poLineId);
      if (!g) goods.set(l.poLineId, { description: l.description, received: l.qty, cost: l.unitCostSen, ordered: l.orderedQty, orderCost: l.orderCostSen });
      else {
        g.cost = Math.round((g.cost * g.received + l.unitCostSen * l.qty) / (g.received + l.qty));
        g.received += l.qty;
      }
    }
  }
  return goods;
}

/** The deliveries this bill may charge for, and what it says about each item on the ticked ones. */
export function DeliveriesPanel({ open, chosen, setChosen, goods, itemOf, onItem }: {
  open: Delivery[];
  chosen: string[];
  setChosen: Dispatch<SetStateAction<string[]>>;
  goods: Map<string, Goods>;
  itemOf(id: string): Item;
  onItem(id: string, patch: Partial<Item>): void;
}) {
  const matched = open.some((d) => chosen.includes(d.receiptId));
  return (
    <Panel title="Goods you already received">
      <p className="text-sm text-ink-2">Tick the deliveries this bill charges for, so the stock is not counted twice.</p>
      {open.map((d) => (
        <label key={d.receiptId} className="flex min-h-12 items-center gap-3 text-sm">
          <input type="checkbox" className="size-5" checked={chosen.includes(d.receiptId)}
            onChange={(e) => setChosen((c) => (e.target.checked ? [...c, d.receiptId] : c.filter((x) => x !== d.receiptId)))} />
          {d.po}, delivery {d.receiptNo}, {formatDateDMY(d.date)}, {money(d.totalSen)}
        </label>
      ))}
      {matched ? (
        <>
          <p className="mt-2 text-sm">Change a number if the bill says something else.</p>
          {[...goods].map(([id, g]) => (
            <div key={id} className="mt-2 grid items-end gap-2 sm:grid-cols-3">
              <p className="text-sm">{g.description}: ordered {g.ordered} at {money(g.orderCost)}, received {g.received} at {money(g.cost)}</p>
              <Field label={`Quantity on the bill, ${g.description}`}>
                <input className={inputClass} inputMode="numeric" value={itemOf(id).qty} onChange={(e) => onItem(id, { qty: e.target.value })} />
              </Field>
              <MoneyInput label={`Price on the bill, ${g.description}`} value={itemOf(id).cost} onChange={(cost) => onItem(id, { cost })} />
            </div>
          ))}
        </>
      ) : null}
    </Panel>
  );
}
