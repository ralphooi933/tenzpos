import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatDateDMY, formatReceipt, formatRM, legacyNameOf, mytDayBoundsUtc, parseRM, toMyt, type PaymentType } from '../../../domain';
import type { Preorder, Refund, Sale, SaleLine, Staff } from '../../db/schema';
import { receiptInputFromSale } from '../../services/receipt';
import { listPaymentTypes } from '../../services/paymentTypes';
import { remainingQty, voidSale } from '../../services/refunds';
import { getOpenShift } from '../../services/shift';
import { otherSaleLogin, preorderLoginMessage, saleLoginMessage } from '../../services/tabletLogin';
import { Button, Chip, inputClass, errorBoxClass } from '../../../ui';
import { DateField } from '../../../shared/DateField';
import { Dialog } from '../components/Dialog';
import { useApproval } from '../components/Approval';
import { OwnerPinDialog } from '../components/OwnerPinDialog';
import { recordAuditEvent } from '../../services/permissions';
import { useDeps } from '../DepsContext';
import { printErrorMessage, usePrint } from '../PrintContext';
import { pickupDate, timeText, whenText } from '../pickupFormat';
import { actionErrorMessage, RefundDialog } from './RefundDialog';

type Filter = 'all' | 'sales' | 'preorders';
type PreorderEvent = 'Placed' | 'Collected' | 'Cancelled';

/** One pre-order event (placed, collected or cancelled) on the chosen day. */
interface PreorderRow {
  preorder: Preorder;
  event: PreorderEvent;
  at: string;
  /** Receipt number of the payment sale; null while unpaid. */
  receiptNo: string | null;
  totalSen: number;
}

interface Row {
  sale: Sale;
  lines: SaleLine[];
  refunds: Refund[];
  remaining: Record<string, number>;
  /** Status of the sale's pre-order; null for a counter sale. */
  preorderStatus: Preorder['status'] | null;
}

export type SaleStatusLabel = 'Voided' | 'Refunded' | 'Partly refunded' | 'Completed';

export function saleStatusLabel(sale: Sale, lines: SaleLine[], remaining: Record<string, number>): SaleStatusLabel {
  if (sale.status === 'voided') return 'Voided';
  const left = lines.reduce((n, l) => n + (remaining[l.id] ?? l.qty), 0);
  if (lines.length > 0 && left === 0) return 'Refunded';
  if (lines.some((l) => (remaining[l.id] ?? l.qty) < l.qty)) return 'Partly refunded';
  return 'Completed';
}

function bySale<T extends { saleId: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.saleId);
    if (list) list.push(row);
    else out.set(row.saleId, [row]);
  }
  return out;
}

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function preorderBadge(p: Preorder): string {
  if (p.status === 'collected') return 'Collected';
  if (p.status === 'cancelled') return 'Cancelled';
  if (p.saleId === null) return 'Unpaid';
  return p.status === 'ready' ? 'Ready' : 'Placed';
}

const methodName = (types: PaymentType[] | undefined, id: string): string => types?.find((t) => t.id === id)?.name ?? legacyNameOf(id);

export function History({ staff }: { staff: Staff }) {
  const deps = useDeps();
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [openPreorder, setOpenPreorder] = useState<PreorderRow | null>(null);
  const paymentTypes = useLiveQuery(() => listPaymentTypes(deps), [deps]);
  const query = search.trim();
  const todayNow = toMyt(deps.now()).dateISO;
  const chosen = day ?? todayNow;

  const data = useLiveQuery(async () => {
    const today = toMyt(deps.now()).dateISO;
    const chosenDay = day ?? today;
    const all = () => deps.db.sales.orderBy('createdAt').reverse().toArray();
    let sales: Sale[];
    if (query.includes('-')) {
      const q = query.toLowerCase();
      sales = (await all()).filter((s) => s.receiptNo.toLowerCase().includes(q));
    } else if (parseRM(query) !== null) {
      const sen = parseRM(query);
      sales = (await all()).filter((s) => s.summary.totalSen === sen);
    } else if (query === '') {
      const { startUtc, endUtc } = mytDayBoundsUtc(chosenDay);
      sales = await deps.db.sales.where('createdAt').between(startUtc, endUtc, true, false).reverse().toArray();
    } else {
      sales = [];
    }
    const ids = sales.map((s) => s.id);
    const lines = await deps.db.saleLines.where('saleId').anyOf(ids).toArray();
    const refunds = await deps.db.refunds.where('saleId').anyOf(ids).toArray();
    const preorderIds = sales.flatMap((s) => (s.preorderId ? [s.preorderId] : []));
    const preorders = new Map(
      (await deps.db.preorders.bulkGet(preorderIds)).flatMap((p) => (p ? [[p.id, p.status] as const] : [])),
    );
    const linesBySale = bySale(lines);
    const refundsBySale = bySale(refunds);
    const rows: Row[] = sales.map((sale) => {
      const l = (linesBySale.get(sale.id) ?? []).sort((a, b) => a.lineIndex - b.lineIndex);
      const r = refundsBySale.get(sale.id) ?? [];
      const preorderStatus = sale.preorderId ? (preorders.get(sale.preorderId) ?? null) : null;
      return { sale, lines: l, refunds: r, remaining: remainingQty(l, r), preorderStatus };
    });
    // Pre-orders themselves: placed, collected or cancelled on the chosen day (not while searching).
    const preorderRows: PreorderRow[] = [];
    if (query === '') {
      const { startUtc, endUtc } = mytDayBoundsUtc(chosenDay);
      const inDay = (iso: string | null) => iso !== null && iso >= startUtc && iso < endUtc;
      // Only orders with something to show for this day, so only their sales are looked up.
      const all = (await deps.db.preorders.toArray()).filter(
        (p) => inDay(p.createdAt) || (p.status === 'collected' && inDay(p.updatedAt)) || (p.status === 'cancelled' && inDay(p.cancelledAt ?? p.updatedAt)),
      );
      const saleIds = all.flatMap((p) => (p.saleId ? [p.saleId] : []));
      const paySales = new Map((await deps.db.sales.bulkGet(saleIds)).flatMap((x) => (x ? [[x.id, x] as const] : [])));
      for (const p of all) {
        const paid = p.saleId ? paySales.get(p.saleId) : undefined;
        const base = { preorder: p, receiptNo: paid?.receiptNo ?? null, totalSen: paid?.summary.totalSen ?? p.dueSen ?? 0 };
        if (inDay(p.createdAt)) preorderRows.push({ ...base, event: 'Placed', at: p.createdAt });
        if (p.status === 'collected' && inDay(p.updatedAt)) preorderRows.push({ ...base, event: 'Collected', at: p.updatedAt });
        if (p.status === 'cancelled' && inDay(p.cancelledAt ?? p.updatedAt)) {
          preorderRows.push({ ...base, event: 'Cancelled', at: p.cancelledAt ?? p.updatedAt });
        }
      }
    }
    return { today, rows, preorderRows, staffNames: new Map((await deps.db.staff.toArray()).map((s) => [s.id, s.name])) };
  }, [deps, query, day]);

  const nav = 'text-xl font-semibold';
  const rows = filter === 'preorders' ? [] : (data?.rows ?? []);
  const preorderRows = filter === 'sales' ? [] : (data?.preorderRows ?? []);
  type Item = { at: string; key: string; sale?: Row; po?: PreorderRow };
  const items: Item[] = [
    ...rows.map((r): Item => ({ at: r.sale.createdAt, key: `s-${r.sale.id}`, sale: r })),
    ...preorderRows.map((po): Item => ({ at: po.at, key: `p-${po.preorder.id}-${po.event}`, po })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.key < b.key ? 1 : -1));
  const selected = (data?.rows ?? []).find((r) => r.sale.id === selectedId) ?? null;

  return (
    <section className="mx-auto max-w-4xl p-6 max-sm:p-3">
      <h1 className="mb-4 text-3xl font-bold text-ink">History</h1>
      <input
        type="search"
        aria-label="Search receipt or amount"
        placeholder="Receipt no (T1-000123) or amount (13.50)"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className={`${inputClass} mb-4 w-full rounded-2xl px-4 text-lg`}
      />
      {query === '' ? (
        <div className="mb-3 flex items-center gap-2 max-sm:flex-wrap">
          <Button size="icon" aria-label="Previous day" onClick={() => setDay(addDays(chosen, -1))} className={nav}>
            ‹
          </Button>
          <DateField
            aria-label="Date"
            value={chosen}
            max={todayNow}
            onChange={(iso) => iso && setDay(iso)}
            className="relative flex min-h-12 items-center rounded-xl border border-line bg-surface px-3 text-lg text-ink"
          />
          <Button size="icon" aria-label="Next day" disabled={chosen >= todayNow} onClick={() => setDay(addDays(chosen, 1))} className={nav}>
            ›
          </Button>
          <Button disabled={chosen === todayNow} onClick={() => setDay(null)} className={nav}>
            Today
          </Button>
          <div className="ml-auto flex gap-2 max-sm:ml-0">
            {(['all', 'sales', 'preorders'] as const).map((f) => (
              <Chip key={f} selected={filter === f} onClick={() => setFilter(f)} className="text-lg font-semibold">
                {f === 'all' ? 'All' : f === 'sales' ? 'Sales' : 'Pre-orders'}
              </Chip>
            ))}
          </div>
        </div>
      ) : (
        <p className="mb-2 text-ink-2">Search results, all dates</p>
      )}
      {data && items.length === 0 && (
        <p className="py-8 text-center text-xl text-ink-2">{query === '' ? 'Nothing on this day' : 'No sales found'}</p>
      )}
      <ul className="space-y-2">
        {items.map((it) =>
          it.sale ? (
            <li key={it.key}>
              <button
                type="button"
                onClick={() => setSelectedId(it.sale!.sale.id)}
                className="flex min-h-14 w-full items-center gap-4 max-sm:flex-wrap max-sm:gap-x-3 max-sm:gap-y-0 max-sm:px-3 rounded-2xl border border-line bg-surface px-5 py-2 text-left text-lg text-ink hover:bg-raised"
              >
                <span className="w-32 font-semibold max-sm:w-auto">{it.sale.sale.receiptNo}</span>
                <span className="w-44 text-ink-2 max-sm:w-auto">
                  {pickupDate(it.sale.sale.createdAt) !== data?.today ? whenText(it.sale.sale.createdAt) : timeText(it.sale.sale.createdAt)}
                </span>
                <span className="w-28 font-semibold tabular-nums max-sm:w-auto">{formatRM(it.sale.sale.summary.totalSen)}</span>
                <span className="w-28 text-ink-2 max-sm:w-auto">{methodName(paymentTypes, it.sale.sale.paymentMethod)}</span>
                <span className="flex-1 text-right font-medium">
                  {it.sale.sale.source === 'preorder' && (
                    <span className="mr-2 rounded-full bg-preorder/15 px-2 py-0.5 text-sm font-semibold text-preorder-ink">Pre-order</span>
                  )}
                  {saleStatusLabel(it.sale.sale, it.sale.lines, it.sale.remaining)}
                </span>
              </button>
            </li>
          ) : (
            <li key={it.key}>
              <button
                type="button"
                aria-label={`Pre-order for ${it.po!.preorder.customerName}, ${it.po!.event.toLowerCase()}`}
                onClick={() => setOpenPreorder(it.po!)}
                className="flex min-h-14 w-full items-center gap-4 max-sm:flex-wrap max-sm:gap-x-3 max-sm:gap-y-0 max-sm:px-3 rounded-2xl border border-preorder/40 bg-preorder/10 px-5 py-2 text-left text-lg text-ink hover:bg-preorder/15"
              >
                <span className="w-32 font-semibold max-sm:w-auto">{it.po!.receiptNo ?? 'Pre-order'}</span>
                <span className="w-44 text-ink-2 max-sm:w-auto">{`${it.po!.event} ${timeText(it.po!.at)}`}</span>
                <span className="w-28 font-semibold tabular-nums max-sm:w-auto">{formatRM(it.po!.totalSen)}</span>
                <span className="flex-1 truncate text-ink-2">
                  {`${it.po!.preorder.customerName} · pickup ${whenText(it.po!.preorder.pickupAt)}`}
                </span>
                <span className="rounded-full bg-raised px-3 py-1 text-base font-semibold text-ink-2">{preorderBadge(it.po!.preorder)}</span>
              </button>
            </li>
          ),
        )}
      </ul>
      {openPreorder && <PreorderDetail row={openPreorder} onClose={() => setOpenPreorder(null)} />}
      {selected && (
        <SaleDetail
          row={selected}
          staff={staff}
          cashierName={data?.staffNames.get(selected.sale.staffId) ?? ''}
          onClose={() => setSelectedId(null)}
        />
      )}
    </section>
  );
}

function PreorderDetail({ row, onClose }: { row: PreorderRow; onClose: () => void }) {
  const p = row.preorder;
  return (
    <Dialog title={`Pre-order for ${p.customerName}`} onClose={onClose}>
      <p className="mb-1 text-lg font-semibold text-ink">{preorderBadge(p)}</p>
      <p className="text-lg text-ink-2">{`${row.event} ${whenText(row.at)}`}</p>
      <p className="text-lg text-ink-2">{`Pickup ${whenText(p.pickupAt)}`}</p>
      {p.phone && <p className="text-lg text-ink-2">{`Phone ${p.phone}`}</p>}
      {p.notes && <p className="text-lg text-ink-2">{`Notes: ${p.notes}`}</p>}
      {p.status === 'cancelled' && p.cancelReason && <p className="text-lg text-ink-2">{`Cancelled: ${p.cancelReason}`}</p>}
      <ul className="my-3 space-y-1">
        {p.lines.map((l, i) => (
          <li key={i} className="text-lg">
            {l.qty} × {l.itemName} {l.variantName}
            {l.addons && l.addons.length > 0 && (
              <span className="block text-sm text-ink-3">{l.addons.map((a) => `+ ${a.name}`).join(', ')}</span>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xl font-bold tabular-nums">{formatRM(row.totalSen)}</p>
    </Dialog>
  );
}

function SaleDetail({
  row,
  staff,
  cashierName,
  onClose,
}: {
  row: Row;
  staff: Staff;
  cashierName: string;
  onClose: () => void;
}) {
  const deps = useDeps();
  const settings = useLiveQuery(() => deps.db.settings.get('settings'), [deps]);
  const paymentTypes = useLiveQuery(() => listPaymentTypes(deps), [deps]);
  const openShift = useLiveQuery(() => getOpenShift(deps), [deps]);
  // undefined while loading (no button yet), null when the sale is this tablet login's own.
  const otherLogin = useLiveQuery(() => otherSaleLogin(deps, row.sale), [deps, row.sale.receiptNo]);
  const approval = useApproval(staff);
  const [reprint, setReprint] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const print = usePrint();
  const [printing, setPrinting] = useState(false);
  const [printNote, setPrintNote] = useState<{ ok: boolean; text: string } | null>(null);
  const { sale, lines, refunds, remaining, preorderStatus } = row;

  const status = saleStatusLabel(sale, lines, remaining);
  const hasRemaining = lines.some((l) => (remaining[l.id] ?? 0) > 0);
  // An uncollected pre-order is cancelled (with its refund) from Pickups, never refunded here.
  const uncollectedPreorder = sale.source === 'preorder' && preorderStatus !== 'collected';
  const refundable = sale.status !== 'voided' && hasRemaining;
  const mayRefund = refundable && !uncollectedPreorder;
  const mayVoid = sale.status === 'completed' && sale.source !== 'preorder' && openShift?.id === sale.shiftId;
  const canRefund = mayRefund && otherLogin === null;
  const canVoid = mayVoid && otherLogin === null;

  /** Reprinting needs the permission or a manager; every reprint goes in the audit log (best effort). */
  function reprintGate(run: () => void) {
    approval.require(
      'reprint_receipt',
      (by) => {
        run();
        void recordAuditEvent(deps, {
          kind: 'receipt_reprint',
          staffId: staff.id,
          approvedBy: by?.id ?? null,
          detail: { saleId: sale.id, receiptNo: sale.receiptNo },
        }).catch(() => undefined);
      },
      { title: 'Ask a manager to reprint' },
    );
  }

  async function doVoid(pin: string) {
    setVoiding(false);
    setBusy(true);
    setError(null);
    try {
      await voidSale(deps, { requestId: deps.newId(), staffId: staff.id, ownerPin: pin, saleId: sale.id });
    } catch (e) {
      setError(actionErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function doPrintAgain() {
    setPrinting(true);
    setPrintNote(null);
    try {
      await print.printSale(sale.id, { reprint: true });
      setPrintNote({ ok: true, text: 'Sent to the printer' });
    } catch (e) {
      setPrintNote({ ok: false, text: printErrorMessage(e) });
    } finally {
      setPrinting(false);
    }
  }

  const text = settings
    ? formatReceipt(receiptInputFromSale(sale, lines, settings, cashierName, reprint, undefined, paymentTypes?.find((t) => t.id === sale.paymentMethod)), settings.receiptWidth).join('\n')
    : '';
  const action = 'flex-1 text-xl font-bold';

  return (
    <>
      <Dialog title={`Sale ${sale.receiptNo}`} size="lg" onClose={busy || refunding || voiding ? undefined : onClose}>
        <div className="flex gap-6 max-sm:flex-col">
          <pre
            data-testid="receipt"
            className="w-fit max-w-full overflow-x-auto rounded-xl bg-sunk p-4 font-mono text-sm leading-snug text-ink ring-1 ring-line"
          >
            {text}
          </pre>
          <div className="flex-1">
            <p className="mb-2 text-xl font-semibold text-ink">{status}</p>
            <ul className="mb-4 space-y-1">
              {lines.map((l) => (
                <li key={l.id} className="flex justify-between gap-2">
                  <span>
                    {l.qty} × {l.variantName}
                  </span>
                  <span data-testid="line-remaining" className="text-ink-2">
                    Remaining {remaining[l.id] ?? l.qty}
                  </span>
                </li>
              ))}
            </ul>
            {refunds.length > 0 && (
              <ul className="mb-4 space-y-1">
                {refunds.map((r) => (
                  <li key={r.id} className="text-ink-2">
                    {`${r.isVoid ? 'Void' : 'Refund'} ${formatRM(r.totalSen)} (${methodName(paymentTypes, r.method)}) — ${r.reason}`}
                  </li>
                ))}
              </ul>
            )}
            {refundable && uncollectedPreorder && !otherLogin && <p className="mb-3 text-lg text-ink-2">Cancel it from Pickups</p>}
            {otherLogin && (refundable || mayVoid) && (
              <p className="mb-3 text-lg text-ink-2">{uncollectedPreorder ? preorderLoginMessage(otherLogin) : saleLoginMessage(otherLogin)}</p>
            )}
            {error && (
              <p role="alert" className={`mb-3 text-lg font-medium ${errorBoxClass}`}>
                {error}
              </p>
            )}
            {printNote && (
              <p role={printNote.ok ? 'status' : 'alert'} className={`mb-3 text-lg font-medium ${printNote.ok ? 'text-success' : errorBoxClass}`}>
                {printNote.text}
              </p>
            )}
          </div>
        </div>
        <div className="mt-4 flex gap-3 max-sm:flex-wrap">
          <Button size="lg" onClick={() => reprintGate(() => setReprint(true))} className={action}>
            Reprint
          </Button>
          <Button size="lg" disabled={printing} onClick={() => reprintGate(() => void doPrintAgain())} className={action}>
            Print again
          </Button>
          {canRefund && (
            <Button
              variant="primary"
              size="lg"
              disabled={busy}
              onClick={() => {
                setError(null);
                setRefunding(true);
              }}
              className={action}
            >
              Refund
            </Button>
          )}
          {canVoid && (
            <Button
              variant="danger"
              size="lg"
              disabled={busy}
              onClick={() => {
                setError(null);
                setVoiding(true);
              }}
              className={action}
            >
              Void
            </Button>
          )}
        </div>
      </Dialog>
      {approval.dialog}
      {refunding && (
        <RefundDialog
          sale={sale}
          lines={lines}
          remaining={remaining}
          refunds={refunds}
          staffId={staff.id}
          onDone={() => setRefunding(false)}
          onClose={() => setRefunding(false)}
        />
      )}
      {voiding && (
        <OwnerPinDialog title="Manager PIN required" onEntered={(pin) => void doVoid(pin)} onCancel={() => setVoiding(false)} />
      )}
    </>
  );
}
