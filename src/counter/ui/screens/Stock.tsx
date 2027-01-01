import { useId, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Sen, Variant } from '../../../domain';
import type { Item, Staff } from '../../db/schema';
import { NoOpenShiftError, ValidationError } from '../../services/errors';
import { currentStock, dispose, markDown, stockIn, type StockInfo } from '../../services/stock';
import { Badge, Button, Chip, inputClass, errorBoxClass } from '../../../ui';
import { useApproval } from '../components/Approval';
import { Dialog } from '../components/Dialog';
import { NumberPad } from '../components/NumberPad';
import { useDeps } from '../DepsContext';

type Action = 'in' | 'dispose' | 'markdown';

function errorMessage(e: unknown): string {
  if (e instanceof NoOpenShiftError) return 'Open a shift first';
  if (e instanceof ValidationError) return e.message === 'no clearance variant' ? 'This item has no clearance variant' : e.message;
  return 'Something went wrong — please try again';
}

const REASONS = ['Expired', 'Damaged', 'Staff meal', 'Sample / tasting', 'Other'] as const;

function Thumb({ item, name }: { item: Item | undefined; name: string }) {
  if (item?.photoUrl) return <img src={item.photoUrl} alt="" className="h-10 w-10 rounded-lg object-cover" />;
  return (
    <div aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-lg bg-raised">
      <span className="text-xl font-bold text-ink-3">{name.trim().charAt(0).toUpperCase()}</span>
    </div>
  );
}

const FIELD = `${inputClass} mt-1 w-full text-lg font-normal`;

function StockDialog({
  action,
  variant,
  stock,
  staff,
  approvedBy,
  onDone,
  onClose,
}: {
  action: Action;
  variant: Variant;
  stock: StockInfo;
  staff: Staff;
  /** The manager who allowed it when the staff member's role does not. */
  approvedBy?: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const uid = useId();
  const deps = useDeps();
  // One request id per dialog open, so a retried confirm cannot write the movement twice.
  const [requestId] = useState(() => deps.newId());
  const [source, setSource] = useState<'baked' | 'supplier'>('baked');
  const [qty, setQty] = useState('');
  const [supplier, setSupplier] = useState('');
  const [cost, setCost] = useState<Sen>(0);
  const [chip, setChip] = useState<(typeof REASONS)[number] | null>(null);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const qtyN = qty.trim() === '' ? NaN : Number(qty);
  const qtyOk = Number.isInteger(qtyN) && qtyN >= 1;
  // Mark-down only needs units on hand, but taking reserved ones leaves pre-orders short.
  const reason = chip === 'Other' ? other.trim() : (chip ?? '');
  const reasonOk = reason !== '';
  const canConfirm = qtyOk && (action !== 'dispose' || reasonOk);
  const takesReserved = action === 'markdown' && qtyOk && qtyN > stock.available && qtyN <= stock.onHand;
  const title = action === 'in' ? 'Stock in' : action === 'dispose' ? 'Stock out' : 'Mark down';
  const confirm = action === 'in' ? 'Add stock' : action === 'dispose' ? 'Confirm stock out' : 'Confirm mark down';

  async function submit() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const n = qty.trim() === '' ? NaN : Number(qty);
      const base = { requestId, staffId: staff.id, variantId: variant.id, qty: n, ...(approvedBy ? { approvedBy } : {}) };
      if (action === 'in') {
        await stockIn(deps, {
          ...base,
          source,
          ...(source === 'supplier' ? { supplierName: supplier, unitCostSen: cost } : {}),
        });
      } else if (action === 'dispose') {
        await dispose(deps, { ...base, reason });
      } else {
        await markDown(deps, base);
      }
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog title={title} onClose={busy ? undefined : onClose}>
      <p className="mb-3 text-lg font-semibold text-ink-2">{variant.name}</p>
      {action === 'in' && (
        <div role="group" aria-label="Source" className="mb-3 flex gap-2">
          {(['baked', 'supplier'] as const).map((s) => (
            <Chip key={s} selected={source === s} onClick={() => setSource(s)} className="flex-1 text-lg font-semibold">
              {s === 'baked' ? 'Baked' : 'Supplier'}
            </Chip>
          ))}
        </div>
      )}
      <label htmlFor={`${uid}-qty`} className="mb-3 block text-lg font-semibold">
        Quantity
        <input id={`${uid}-qty`} type="number" inputMode="numeric" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} className={FIELD} />
      </label>
      {action === 'in' && source === 'supplier' && (
        <>
          <label htmlFor={`${uid}-supplier`} className="mb-3 block text-lg font-semibold">
            Supplier name
            <input id={`${uid}-supplier`} type="text" value={supplier} onChange={(e) => setSupplier(e.target.value)} className={FIELD} />
          </label>
          <p className="mb-1 text-lg font-semibold">Cost per unit</p>
          <div className="mb-3 flex justify-center">
            <NumberPad value={cost} onChange={setCost} disabled={busy} />
          </div>
        </>
      )}
      {action === 'dispose' && (
        <>
          <div role="group" aria-label="Reason" className="mb-3 flex flex-wrap gap-2">
            {REASONS.map((r) => (
              <Chip key={r} selected={chip === r} onClick={() => setChip(r)} className="text-lg font-semibold">
                {r}
              </Chip>
            ))}
          </div>
          {chip === 'Other' && (
            <label htmlFor={`${uid}-other`} className="mb-3 block text-lg font-semibold">
              Other reason
              <input id={`${uid}-other`} type="text" value={other} onChange={(e) => setOther(e.target.value)} className={FIELD} />
            </label>
          )}
        </>
      )}
      {takesReserved && (
        <p className="mb-3 rounded-xl bg-warn/10 px-3 py-2 text-lg font-medium text-warn ring-1 ring-warn/40">
          Some of these are reserved for pre-orders
        </p>
      )}
      <p role="alert" className={`mb-3 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <Button variant="primary" size="lg" disabled={busy || !canConfirm} onClick={() => void submit()} className="w-full text-xl">
        {confirm}
      </Button>
    </Dialog>
  );
}

export function Stock({ staff }: { staff: Staff }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  const [dialog, setDialog] = useState<{ action: Action; variant: Variant; approvedBy?: string } | null>(null);
  /** Stock in needs the stock-in permission; stock out and mark down need mark down and wastage: else ask a manager. */
  const open = (action: Action, variant: Variant) =>
    approval.require(action === 'in' ? 'stock_in' : 'markdown_wastage', (by) => setDialog({ action, variant, approvedBy: by?.id }), {
      title: action === 'in' ? 'Ask a manager for stock in' : 'Ask a manager for mark down or wastage',
    });
  const data = useLiveQuery(async () => {
    const [categories, variants, items, stock] = await Promise.all([
      deps.db.categories.toArray(),
      deps.db.variants.toArray(),
      deps.db.items.toArray(),
      currentStock(deps),
    ]);
    return { categories, variants, items, stock };
  }, [deps]);

  if (!data) return <section className="p-6" />;
  const { categories, variants, items, stock } = data;
  const itemsById = new Map(items.map((i) => [i.id, i]));
  const active = variants.filter((v) => v.active && itemsById.get(v.itemId)?.active !== false);
  const hasClearance = new Set(active.filter((v) => v.clearanceOfVariantId).map((v) => v.clearanceOfVariantId!));
  const groups = categories
    .filter((c) => c.active)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => ({ category: c, variants: active.filter((v) => v.categoryId === c.id) }))
    .filter((g) => g.variants.length > 0);

  const btn = 'whitespace-nowrap text-base font-semibold';
  const th = 'sticky top-0 z-10 border-b border-line bg-raised px-3 py-2 text-xs font-semibold uppercase tracking-wide text-ink-3';
  const num = (n: number) => `px-3 py-1 text-right tabular-nums max-sm:flex max-sm:justify-between max-sm:before:text-ink-3 max-sm:before:content-[attr(data-label)] ${n < 0 ? 'text-danger' : ''}`;
  return (
    <section className="p-6 max-sm:p-3">
      <h1 className="mb-4 text-3xl font-bold text-ink">Stock</h1>
      <div className="rounded-2xl border border-line bg-surface text-ink">
        <table aria-label="Stock" className="w-full table-fixed border-collapse text-left text-base max-sm:block">
          <colgroup className="max-sm:hidden">
            <col style={{ width: 56 }} />
            <col />
            <col style={{ width: 110 }} />
            <col style={{ width: 110 }} />
            <col style={{ width: 110 }} />
            <col style={{ width: 340 }} />
          </colgroup>
          <thead className="max-sm:sr-only">
            <tr>
              <th scope="col" className={`${th} rounded-tl-2xl`}>
                <span className="sr-only">Photo</span>
              </th>
              <th scope="col" className={th}>Item</th>
              <th scope="col" className={`${th} text-right`}>On hand</th>
              <th scope="col" className={`${th} text-right`}>Reserved</th>
              <th scope="col" className={`${th} text-right`}>Available</th>
              <th scope="col" className={`${th} rounded-tr-2xl text-right`}>Actions</th>
            </tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.category.id} aria-label={g.category.name} className="divide-y divide-line-soft max-sm:block">
              <tr className="max-sm:block">
                <th scope="colgroup" colSpan={6} className="border-b border-line-soft bg-sunk/60 px-3 pb-1 pt-4 max-sm:block text-left text-xl font-bold text-ink-2">
                  {g.category.name}
                </th>
              </tr>
              {g.variants.map((v) => {
                const s: StockInfo = stock[v.id] ?? { onHand: 0, reserved: 0, available: 0, low: false };
                return (
                  <tr key={v.id} aria-label={`Stock ${v.name}`} className="h-14 hover:bg-raised max-sm:block max-sm:h-auto max-sm:py-2">
                    <td className="px-3 py-1 max-sm:hidden">
                      <Thumb item={itemsById.get(v.itemId)} name={v.name} />
                    </td>
                    <td className="px-3 py-1 font-semibold max-sm:block">
                      <div className="flex min-w-0 items-center">
                        <span className="min-w-0 truncate" title={v.name}>{v.name}</span>
                        {s.available < 0 && s.madeToOrder !== true && (
                          <span className="ml-2 shrink-0"><Badge tone="danger">Negative</Badge></span>
                        )}
                        {s.low && (
                          <span className="ml-2 shrink-0"><Badge tone="warn">Low</Badge></span>
                        )}
                      </div>
                    </td>
                    <td data-testid="on-hand" data-label="On hand" className={num(s.onHand)}>{s.onHand}</td>
                    <td data-testid="reserved" data-label="Reserved" className={num(s.reserved)}>{s.reserved}</td>
                    <td data-testid="available" data-label="Available" className={`${num(s.available)} font-bold`}>{s.available}</td>
                    <td className="px-3 py-1 max-sm:block">
                      <div className="flex justify-end gap-2 max-sm:flex-wrap max-sm:justify-start">
                        <Button aria-label={`Stock in ${v.name}`} className={btn} onClick={() => open('in', v)}>
                          Stock in
                        </Button>
                        <Button aria-label={`Stock out ${v.name}`} className={btn} onClick={() => open('dispose', v)}>
                          Stock out
                        </Button>
                        {hasClearance.has(v.id) && (
                          <Button aria-label={`Mark down ${v.name}`} className={btn} onClick={() => open('markdown', v)}>
                            Mark down
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
      </div>
      {approval.dialog}
      {dialog && (
        <StockDialog
          action={dialog.action}
          variant={dialog.variant}
          stock={stock[dialog.variant.id] ?? { onHand: 0, reserved: 0, available: 0, low: false }}
          staff={staff}
          approvedBy={dialog.approvedBy}
          onDone={() => setDialog(null)}
          onClose={() => setDialog(null)}
        />
      )}
    </section>
  );
}
