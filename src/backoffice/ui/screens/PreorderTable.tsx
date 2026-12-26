import { formatDateDMY, formatRM } from '../../../domain';
import type { OutletSet } from '../../services/outlets';
import type { PreorderRow } from '../../services/preorders';
import { Badge, Button } from '../../../ui';
import { mytParts } from './preorderTime';

const summary = (r: PreorderRow): string => r.lines.map((l) => `${l.qty} x ${l.itemName} ${l.variantName}`).join(', ');

export function PreorderTable({ rows, today, outlets, flagged, staffNames, busy, onStatus, onEdit, onCancel }: {
  rows: PreorderRow[];
  today: string;
  outlets: OutletSet | null;
  /** Orders where a change made on a tablet was refused. */
  flagged: Set<string>;
  staffNames: Map<string, string>;
  busy: boolean;
  onStatus(row: PreorderRow, status: 'ready' | 'collected'): void;
  onEdit(row: PreorderRow): void;
  onCancel(row: PreorderRow): void;
}) {
  return (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2">Pickup</th>
              <th>Customer</th>
              <th>Items</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const open = r.status === 'open' || r.status === 'ready';
              const p = mytParts(r.pickupAt);
              // Still open after its pickup day: the customer has not come, so it is flagged for a call.
              const overdue = open && p.date < today;
              const cancelledAt = r.cancelledAt === null ? null : mytParts(r.cancelledAt);
              return (
                <tr key={r.id} className={`border-b border-line-soft align-top ${overdue ? 'bg-danger/10' : 'hover:bg-surface'}`}>
                  <td className="py-2 whitespace-nowrap">
                    {formatDateDMY(p.date)} {p.time}
                  </td>
                  <td>
                    {r.customerName}
                    <div className="text-xs text-ink-3">{r.phone}</div>
                    {outlets?.multi && r.outletId ? <div className="text-xs text-ink-3">{`Outlet: ${outlets.nameOf(r.outletId)}`}</div> : null}
                    {r.notes ? <div className="text-xs text-ink-3">{r.notes}</div> : null}
                  </td>
                  <td>{summary(r)}</td>
                  <td>
                    <span className="capitalize">
                      <Badge tone={r.status === 'open' ? 'preorder' : r.status === 'ready' ? 'success' : r.status === 'cancelled' ? 'danger' : 'neutral'}>{r.status}</Badge>
                    </span>
                    {r.status === 'cancelled' ? null : r.saleId !== null ? (
                      <span className="ml-2">
                        <Badge tone="success">Paid</Badge>
                      </span>
                    ) : (
                      <span className="ml-2 tabular-nums">
                        <Badge tone="warn">{`Not paid ${formatRM(r.dueSen ?? 0)}`}</Badge>
                      </span>
                    )}
                    {flagged.has(r.id) ? (
                      <span className="ml-2">
                        <Badge tone="danger">A tablet change was refused</Badge>
                      </span>
                    ) : null}
                    {overdue ? <p className="mt-1 text-xs font-medium text-danger">Not collected — follow up with customer</p> : null}
                    {r.status === 'cancelled' && cancelledAt ? (
                      <p className="mt-1 text-xs text-ink-2">
                        {`Cancelled by ${(r.cancelledBy && staffNames.get(r.cancelledBy)) || 'staff'} on ${formatDateDMY(cancelledAt.date)} ${cancelledAt.time}: ${r.cancelReason || 'no reason given'}`}
                      </p>
                    ) : null}
                  </td>
                  <td className="text-right">
                    {open ? (
                      <div className="flex flex-wrap justify-end gap-1">
                        {r.status === 'open' ? (
                          <Button disabled={busy} aria-label={`Mark ready ${r.customerName}`} onClick={() => onStatus(r, 'ready')} className="text-sm">
                            Ready
                          </Button>
                        ) : null}
                        {r.saleId !== null ? (
                          <Button disabled={busy} aria-label={`Mark collected ${r.customerName}`} onClick={() => onStatus(r, 'collected')} className="text-sm">
                            Collected
                          </Button>
                        ) : null}
                        <Button aria-label={`Edit ${r.customerName}`} onClick={() => onEdit(r)} className="text-sm">
                          Edit
                        </Button>
                        <Button aria-label={`Cancel ${r.customerName}`} onClick={() => onCancel(r)} className="text-sm">
                          Cancel
                        </Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-3 text-ink-3">
                  No pre-orders.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
  );
}
