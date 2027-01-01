import { useRef, useCallback, useEffect, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  evenShares, formatRM, linesTotalSen, openLines, priceCart, splitByItem, type LineQty, type PricingContext,
} from '../../../domain';
import type { LocalFloorTable, LocalOrder, LocalOrderLine, Settings, Staff } from '../../db/schema';
import { loadPricingContext } from '../../services/catalog';
import { ValidationError } from '../../services/errors';
import { billInput } from '../../services/receipt';
import type { SaleResult } from '../../services/sales';
import { allPicks, assertPayable, mergeTables, moveTable, orderCart, refreshFloor, voidOrderLine } from '../../services/tableOrders';
import { Badge, Button, errorBoxClass, inputClass } from '../../../ui';
import { useApproval } from '../components/Approval';
import { Dialog } from '../components/Dialog';
import { useDeps } from '../DepsContext';
import { usePhone } from '../usePhone';
import { printErrorMessage, usePrint } from '../PrintContext';
import { useSync } from '../SyncContext';
import { Payment } from './Payment';
import { ReceiptPreview } from './ReceiptPreview';

const POLL_MS = 5_000;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A round being keyed in on the Sell screen for a table. */
export interface TableRound {
  tableId: string;
  orderId: string | null;
  tableName: string;
}

type Open =
  | { kind: 'void'; line: LocalOrderLine; approvedBy?: string }
  | { kind: 'move' }
  | { kind: 'merge' }
  | { kind: 'split' }
  | { kind: 'even' }
  | { kind: 'pay'; order: LocalOrder; picks: LineQty[]; ctx: PricingContext }
  | null;

const totalOf = (o: LocalOrder): number => linesTotalSen(openLines(o));

export function Tables({ staff, onRound }: { staff: Staff; onRound: (round: TableRound) => void }) {
  const deps = useDeps();
  const { transport } = useSync();
  const print = usePrint();
  const approval = useApproval(staff);
  const areas = useLiveQuery(() => deps.db.floorAreas.toArray(), [deps]);
  const tables = useLiveQuery(() => deps.db.floorTables.toArray(), [deps]);
  const orders = useLiveQuery(() => deps.db.openOrders.where('status').equals('open').toArray(), [deps]);
  const settings = useLiveQuery(() => deps.db.settings.get('settings'), [deps]);
  const [online, setOnline] = useState<boolean | null>(null);
  const [tableId, setTableId] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Open>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SaleResult | null>(null);

  const refresh = useCallback(async () => setOnline(await refreshFloor(deps, transport)), [deps, transport]);
  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  const phone = usePhone();
  const orderPanel = useRef<HTMLElement>(null);
  const table = tables?.find((t) => t.id === tableId) ?? null;
  const onTable = (id: string): LocalOrder[] => (orders ?? []).filter((o) => o.tableId === id);
  const here = table ? onTable(table.id) : [];
  const order = here.find((o) => o.id === orderId) ?? here[0] ?? null;
  // Another tablet's order is read-only until the server is reachable.
  const readOnly = !!order && order.deviceId !== settings?.deviceId && online !== true;

  async function run(job: () => Promise<void>) {
    setError(null);
    try {
      await job();
      setDialog(null);
    } catch (e) {
      setDialog(null);
      setError(messageOf(e));
    }
  }

  async function pay(picks: LineQty[]) {
    if (!order) return;
    setError(null);
    try {
      await assertPayable(deps, transport, order);
      setDialog({ kind: 'pay', order, picks, ctx: await loadPricingContext(deps) });
    } catch (e) {
      setDialog(null);
      setError(messageOf(e));
    }
  }

  async function printBill() {
    if (!order || !table) return;
    setError(null);
    try {
      await print.printBill(await billInput(deps, order, table.name));
    } catch (e) {
      setError(e instanceof ValidationError ? e.message : printErrorMessage(e));
    }
  }

  if (!areas || !tables || !orders || !settings) return null;

  return (
    <div className="flex h-full max-sm:block">
      <section className="min-w-0 flex-1 overflow-y-auto px-6 py-4 max-sm:px-3">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-bold">Tables</h1>
          {online === false ? <Badge tone="warn">Not connected: showing what this tablet has</Badge> : null}
        </div>
        {tables.length === 0 ? (
          <p className="mt-4 text-ink-2">
            No tables yet. Add them in the back office under Settings, then Tables, and connect this tablet once.
          </p>
        ) : null}
        {[...areas]
          .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
          .map((a) => (
            <section key={a.id} aria-label={a.name} className="mt-4">
              <h2 className="text-sm font-bold uppercase tracking-wide text-ink-3">{a.name}</h2>
              <div className="mt-2 grid auto-cols-[8.5rem] auto-rows-[5.5rem] gap-3 overflow-x-auto pb-1">
                {tables
                  .filter((t) => t.areaId === a.id)
                  .map((t: LocalFloorTable) => {
                    const busy = onTable(t.id);
                    const sum = busy.reduce((s, o) => s + totalOf(o), 0);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        aria-label={`Table ${t.name}${busy.length ? `, ${formatRM(sum)} open` : ', free'}`}
                        aria-pressed={t.id === tableId}
                        onClick={() => {
                          setTableId(t.id);
                          setOrderId(null);
                          setError(null);
                          // On a phone the order is below the tables.
                          if (phone) orderPanel.current?.scrollIntoView({ behavior: 'smooth' });
                        }}
                        style={{ gridColumnStart: t.posX + 1, gridRowStart: t.posY + 1 }}
                        className={`rounded-2xl border p-2 text-left ${busy.length ? 'border-live bg-live/15' : 'border-line bg-surface'} ${
                          t.id === tableId ? 'ring-2 ring-live' : ''
                        }`}
                      >
                        <span className="block text-lg font-bold">{t.name}</span>
                        <span className="block text-sm text-ink-2">{busy.length ? formatRM(sum) : `${t.seats} seats`}</span>
                      </button>
                    );
                  })}
              </div>
            </section>
          ))}
      </section>

      <aside ref={orderPanel} aria-label="Table order" className="flex w-[380px] shrink-0 flex-col gap-3 overflow-y-auto border-l border-line-soft bg-sunk p-4 max-sm:w-full max-sm:border-l-0 max-sm:border-t">
        {error ? (
          <p role="alert" className={errorBoxClass}>
            {error}
          </p>
        ) : null}
        {!table ? (
          <p className="text-ink-2">Pick a table.</p>
        ) : (
          <>
            <h2 className="text-xl font-bold">Table {table.name}</h2>
            {here.length > 1 ? (
              <div className="flex flex-wrap gap-2">
                {here.map((o, i) => (
                  <Button key={o.id} aria-pressed={o.id === order?.id} onClick={() => setOrderId(o.id)}>
                    Order {i + 1}
                  </Button>
                ))}
              </div>
            ) : null}
            {readOnly ? <p className="text-sm text-warn">Opened on {order!.deviceId}. Read only until connected.</p> : null}
            {order ? (
              <ul aria-label="Order lines" className="text-sm">
                {openLines(order).map((l) => {
                  const line = l as LocalOrderLine;
                  return (
                    <li key={l.id} className="flex items-center justify-between gap-2 border-b border-line-soft py-1">
                      <span>
                        {l.qty} x {line.name}
                        {line.addons.length > 0 && (
                          <span className="block text-xs text-ink-3">{line.addons.map((x) => `+ ${x.name}`).join(', ')}</span>
                        )}
                        {line.note ? <span className="block text-xs text-warn">Note: {line.note}</span> : null}
                      </span>
                      <span className="flex items-center gap-2">
                        <span className="tabular-nums">{formatRM(l.qty * l.unitPriceSen)}</span>
                        <Button
                          aria-label={`Void ${line.name}`}
                          disabled={readOnly}
                          onClick={() => approval.require('void_line', (by) => setDialog({ kind: 'void', line, ...(by ? { approvedBy: by.id } : {}) }))}
                        >
                          Void
                        </Button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-ink-2">Free.</p>
            )}
            {order ? <p className="text-right text-lg font-bold">Items {formatRM(totalOf(order))}</p> : null}
            <Button
              variant="primary"
              size="xl"
              disabled={readOnly}
              onClick={() => onRound({ tableId: table.id, orderId: order?.id ?? null, tableName: table.name })}
            >
              {order ? 'Add items' : 'Open order'}
            </Button>
            {order ? (
              <div className="grid grid-cols-2 gap-2">
                <Button disabled={online !== true} onClick={() => setDialog({ kind: 'move' })}>
                  Move
                </Button>
                <Button disabled={online !== true || orders.length < 2} onClick={() => setDialog({ kind: 'merge' })}>
                  Merge
                </Button>
                <Button onClick={() => void printBill()}>Print bill</Button>
                <Button disabled={readOnly} onClick={() => setDialog({ kind: 'split' })}>
                  Split by item
                </Button>
                <Button disabled={readOnly} onClick={() => setDialog({ kind: 'even' })}>
                  Split evenly
                </Button>
                <Button variant="primary" disabled={readOnly} onClick={() => void pay(allPicks(order))}>
                  Pay all
                </Button>
              </div>
            ) : null}
          </>
        )}
      </aside>

      {approval.dialog}
      {dialog?.kind === 'void' && order && (
        <VoidDialog
          line={dialog.line}
          qty={openLines(order).find((l) => l.id === dialog.line.id)?.qty ?? 0}
          onClose={() => setDialog(null)}
          onVoid={(qty, reason) =>
            void run(() =>
              voidOrderLine(deps, {
                orderId: order.id, lineId: dialog.line.id, qty, reason, staffId: staff.id,
                ...(dialog.approvedBy ? { approvedBy: dialog.approvedBy } : {}),
              }),
            )
          }
        />
      )}
      {dialog?.kind === 'move' && order && (
        <Dialog title="Move to table" onClose={() => setDialog(null)}>
          <Choices>
            {tables
              .filter((t) => t.id !== order.tableId)
              .map((t) => (
                <Button key={t.id} onClick={() => void run(async () => {
                  await moveTable(deps, transport, order, t.id, staff.id);
                  setTableId(t.id);
                })}>
                  Table {t.name}
                </Button>
              ))}
          </Choices>
        </Dialog>
      )}
      {dialog?.kind === 'merge' && order && (
        <Dialog title="Merge this order into" onClose={() => setDialog(null)}>
          <Choices>
            {orders
              .filter((o) => o.id !== order.id)
              .map((o) => (
                <Button key={o.id} onClick={() => void run(async () => {
                  await mergeTables(deps, transport, order, o, staff.id);
                  setTableId(o.tableId);
                  setOrderId(o.id);
                })}>
                  Table {tables.find((t) => t.id === o.tableId)?.name ?? '?'}, {formatRM(totalOf(o))}
                </Button>
              ))}
          </Choices>
        </Dialog>
      )}
      {dialog?.kind === 'split' && order && <SplitDialog order={order} onClose={() => setDialog(null)} onPay={(p) => void pay(p)} />}
      {dialog?.kind === 'even' && order && (
        <EvenDialog order={order} settings={settings} onClose={() => setDialog(null)} onPay={() => void pay(allPicks(order))} />
      )}
      {dialog?.kind === 'pay' && (
        <Payment
          cart={orderCart(dialog.order, dialog.picks)}
          ctx={dialog.ctx}
          settings={settings}
          staff={staff}
          tableOrder={{ id: dialog.order.id, picks: dialog.picks }}
          onClose={() => setDialog(null)}
          onPaid={(result) => {
            setDialog(null);
            setReceipt(result);
          }}
        />
      )}
      {receipt && (
        <ReceiptPreview sale={receipt.sale} lines={receipt.lines} settings={settings} staffName={staff.name} onDone={() => setReceipt(null)} />
      )}
    </div>
  );
}

const Choices = ({ children }: { children: ReactNode }) => <div className="grid grid-cols-2 gap-2">{children}</div>;

function VoidDialog({ line, qty, onVoid, onClose }: { line: LocalOrderLine; qty: number; onVoid(qty: number, reason: string): void; onClose(): void }) {
  const [n, setN] = useState(String(qty));
  const [reason, setReason] = useState('');
  const count = Number(n);
  return (
    <Dialog title={`Void ${line.name}`} onClose={onClose}>
      <label className="block text-sm text-ink-2">
        Quantity
        <input className={inputClass} type="number" min={1} max={qty} value={n} onChange={(e) => setN(e.target.value)} />
      </label>
      <label className="mt-3 block text-sm text-ink-2">
        Reason
        <input className={inputClass} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </label>
      <Button
        variant="primary"
        className="mt-4 w-full"
        disabled={reason.trim() === '' || !Number.isInteger(count) || count < 1 || count > qty}
        onClick={() => onVoid(count, reason)}
      >
        Void item
      </Button>
    </Dialog>
  );
}

function SplitDialog({ order, onPay, onClose }: { order: LocalOrder; onPay(picks: LineQty[]): void; onClose(): void }) {
  const [picked, setPicked] = useState<Record<string, number>>({});
  const lines = openLines(order) as LocalOrderLine[];
  const picks = Object.entries(picked).filter(([, q]) => q > 0).map(([lineId, qty]) => ({ lineId, qty }));
  const sum = linesTotalSen(splitByItem(order, picks).part);
  const step = (l: LocalOrderLine, by: number) =>
    setPicked((p) => ({ ...p, [l.id]: Math.max(0, Math.min(l.qty, (p[l.id] ?? 0) + by)) }));
  return (
    <Dialog title="Split by item" onClose={onClose}>
      <ul>
        {lines.map((l) => (
          <li key={l.id} className="flex items-center justify-between gap-2 py-1">
            <span>{l.name}</span>
            <span className="flex items-center gap-2">
              <Button aria-label={`Less ${l.name}`} onClick={() => step(l, -1)}>
                -
              </Button>
              <span className="w-16 text-center tabular-nums">
                {picked[l.id] ?? 0} of {l.qty}
              </span>
              <Button aria-label={`More ${l.name}`} onClick={() => step(l, 1)}>
                +
              </Button>
            </span>
          </li>
        ))}
      </ul>
      <Button variant="primary" className="mt-4 w-full" disabled={picks.length === 0} onClick={() => onPay(picks)}>
        Pay these items ({formatRM(sum)} before charges)
      </Button>
    </Dialog>
  );
}

/** What each person owes; the bill is still taken as one sale. */
function EvenDialog({ order, settings, onPay, onClose }: { order: LocalOrder; settings: Settings; onPay(): void; onClose(): void }) {
  const deps = useDeps();
  const [people, setPeople] = useState(2);
  const ctx = useLiveQuery(() => loadPricingContext(deps), [deps, settings]);
  if (!ctx) return null;
  const total = priceCart({ ...orderCart(order, allPicks(order)), paymentMethod: 'card' }, ctx).totalSen;
  const shares = evenShares(total, people);
  return (
    <Dialog title="Split evenly" onClose={onClose}>
      <div className="flex items-center justify-center gap-3">
        <Button aria-label="Fewer people" onClick={() => setPeople((n) => Math.max(2, n - 1))}>
          -
        </Button>
        <span className="text-lg">{people} people</span>
        <Button aria-label="More people" onClick={() => setPeople((n) => Math.min(50, n + 1))}>
          +
        </Button>
      </div>
      <p className="mt-3 text-center text-lg">
        Total {formatRM(total)}: first pays {formatRM(shares[0]!)}
        {shares.length > 1 ? `, each other pays ${formatRM(shares[1]!)}` : ''}
      </p>
      <p className="mt-1 text-center text-sm text-ink-3">Collect the shares, then take the whole bill as one payment.</p>
      <Button variant="primary" className="mt-4 w-full" onClick={onPay}>
        Take payment
      </Button>
    </Dialog>
  );
}
