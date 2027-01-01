import { useEffect, useState, type ReactNode } from 'react';
import { formatRM } from '../../../domain/money';
import { formatIngredientQty } from '../../../domain/recipes';
import { formatDateDMY } from '../../../domain/time';
import { formatMytDateTime } from '../../format';
import { describeFlag, groupPickups, lastSyncedText, pickupDayHeading, pickupItems, type DashboardData } from '../../services/dashboard';
import { methodLabel, type DashboardMetrics } from '../../services/dashboardMetrics';
import { membersSummary, type MembersSummary } from '../../services/members';
import { stockLabel } from '../../services/stock';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Panel } from './Panel';

const rm = (sen: number): string => formatRM(Number.isFinite(sen) ? Math.round(sen) : 0);

const Empty = ({ children }: { children: ReactNode }) => <p className="text-sm text-ink-3">{children}</p>;

function Figures({ rows }: { rows: Array<[string, string]> }) {
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
      {rows.map(([label, v]) => (
        <div key={label} className="contents">
          <dt className="text-ink-2">{label}</dt>
          <dd className="text-right font-medium tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function TopItemsPanel({ cur }: { cur: DashboardMetrics }) {
  const items = cur.byItem.slice(0, 8);
  const max = Math.max(1, ...items.map((i) => i.netSen));
  return (
    <Panel title="Top items">
      {items.length === 0 ? (
        <Empty>No sales in this period.</Empty>
      ) : (
        <ol className="space-y-2 text-sm">
          {items.map((t) => (
            <li key={t.variantId}>
              <div className="flex justify-between gap-3">
                <span>{t.name}</span>
                <span className="tabular-nums text-ink-2">
                  <span>{`${t.qty} sold`}</span> <span className="font-medium text-ink">{rm(t.netSen)}</span>
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-raised" aria-hidden="true">
                <div className="h-1.5 rounded-full bg-live" style={{ width: `${Math.max(2, (t.netSen / max) * 100)}%` }} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

const METHOD_COLORS = ['#006B7A', '#3B82D6', '#7C8AA0', '#B3BFCF'];

export function MethodsPanel({ cur }: { cur: DashboardMetrics }) {
  const total = cur.byMethod.reduce((a, m) => a + m.billNettSen, 0);
  return (
    <Panel title="Payment methods">
      {total === 0 ? (
        <Empty>No sales in this period.</Empty>
      ) : (
        <ul className="space-y-2 text-sm">
          {cur.byMethod.map((m, mi) => {
            const pct = Math.round((m.billNettSen / total) * 1000) / 10;
            return (
              <li key={m.method}>
                <div className="flex justify-between gap-3">
                  <span>{methodLabel(m)}</span>
                  <span className="tabular-nums text-ink-2">
                    <span className="font-medium text-ink">{rm(m.billNettSen)}</span> <span>{`${pct}%`}</span>
                  </span>
                </div>
                <div className="mt-1 h-1.5 rounded-full bg-raised" aria-hidden="true">
                  <div className="h-1.5 rounded-full" style={{ width: `${Math.max(2, pct)}%`, backgroundColor: METHOD_COLORS[mi % METHOD_COLORS.length] }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

/** Day bands for the pickup days, cycled so neighbours differ; today gets the strongest. */
const DAY_TINTS = [
  { box: 'bg-surface ring-line', band: 'bg-raised' },
  { box: 'bg-surface ring-line-soft', band: 'bg-sunk' },
];
const TODAY_TINT = { box: 'bg-surface ring-preorder/50', band: 'bg-preorder/15 text-preorder-ink' };

export function PickupsPanel({ data, today }: { data: DashboardData; today: string }) {
  const days = groupPickups(data.pickups);
  return (
    <Panel
      title="Upcoming pickups"
      className="lg:col-span-2"
      action={
        <a href="#/preorders" className="text-sm font-medium text-preorder-ink underline-offset-2 hover:underline">
          Open pre-orders
        </a>
      }
    >
      {days.length === 0 ? (
        <Empty>No pick-ups in the next 7 days.</Empty>
      ) : (
        <div className="space-y-4">
          {days.map((d, di) => {
            const tint = d.date === today ? TODAY_TINT : DAY_TINTS[di % DAY_TINTS.length]!;
            return (
              <section key={d.date} aria-label={pickupDayHeading(d.date, today)} data-testid={`pickup-day-${d.date}`} className={`overflow-hidden rounded-xl ring-1 ${tint.box}`}>
                <header className={`px-3 py-2 ${tint.band}`}>
                  <h3 className="text-sm font-semibold">{pickupDayHeading(d.date, today)}</h3>
                  <p className="text-xs text-ink-2" data-testid={`day-total-${d.date}`}>
                    {`To bake: ${d.totals.map((t) => `${t.qty}× ${t.name}`).join(', ')}`}
                  </p>
                </header>
                <ul className="divide-y divide-line px-3 text-sm">
                  {d.orders.map((p) => (
                    <li key={p.id} className="py-2">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-medium">{p.customerName}</span>
                        <span className="tabular-nums text-ink-2">{formatMytDateTime(p.pickupAt)}</span>
                        <span className="flex gap-1.5 text-xs">
                          <Badge tone={p.status === 'ready' ? 'success' : 'neutral'}>{p.status === 'ready' ? 'Ready' : 'Open'}</Badge>
                          {p.saleId === null ? (
                            <Badge tone="danger">Unpaid</Badge>
                          ) : (
                            <Badge tone="success">Paid</Badge>
                          )}
                        </span>
                      </div>
                      <p className="mt-0.5">
                        {pickupItems(p).map((it, i) => (
                          <span key={i}>
                            {i > 0 ? ', ' : ''}
                            {`${it.qty}× ${it.name}`}
                            {it.addons.length > 0 ? <span className="text-xs text-ink-3">{` (+ ${it.addons.join(', ')})`}</span> : null}
                          </span>
                        ))}
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

export function ShiftPanel({ data }: { data: DashboardData }) {
  const s = data.latestShift;
  if (!s) {
    return (
      <Panel title="Latest shift">
        <Empty>No shift yet.</Empty>
      </Panel>
    );
  }
  const { shift } = s;
  const closed = shift.closedAt !== null;
  const rows: Array<[string, string]> = [
    ['Opening float', rm(shift.openingFloatSen)],
    ['Cash in', rm(s.cashInSen)],
    ['Cash out', rm(s.cashOutSen)],
  ];
  let verdict: string | null = null;
  if (closed && shift.expectedCashSen !== null && shift.countedCashSen !== null) {
    rows.push(['Expected', rm(shift.expectedCashSen)], ['Counted', rm(shift.countedCashSen)]);
    const diff = shift.countedCashSen - shift.expectedCashSen;
    verdict = diff === 0 ? 'Balanced' : diff < 0 ? `Short by ${rm(-diff)}` : `Over by ${rm(diff)}`;
  }
  return (
    <Panel title="Latest shift">
      <p className="mb-2 text-sm text-ink-2">
        {`Tablet ${shift.deviceId}, opened ${formatMytDateTime(shift.openedAt)}`}
        {closed ? `, closed ${formatMytDateTime(shift.closedAt!)}` : ''}
      </p>
      {closed ? null : <p className="mb-2 text-sm font-medium">Open now: not counted yet.</p>}
      <Figures rows={rows} />
      {verdict ? <p className="mt-2 text-sm font-medium">{verdict}</p> : null}
      {s.alsoOpen?.map((o) => (
        <p key={o.id} className="mt-2 text-sm text-ink-2">{`Also open: tablet ${o.deviceId}, opened ${formatMytDateTime(o.openedAt)}`}</p>
      ))}
    </Panel>
  );
}

/** New members this week and the points owed. Owner only (the server's members summary is owner-only): not asked for a manager, hidden when there are no members. */
export function MembersCard() {
  const deps = useBoDeps();
  const [m, setM] = useState<MembersSummary | null>(null);
  useEffect(() => {
    let live = true;
    const since = new Date(deps.now().getTime() - 7 * 86_400_000).toISOString();
    membersSummary(deps, since).then((r) => live && setM(r), () => undefined);
    return () => {
      live = false;
    };
  }, [deps]);
  if (!m || m.total === 0) return null;
  return (
    <Panel title="Members">
      <Figures
        rows={[
          ['Members', String(m.total)],
          ['New this week', String(m.newSince)],
          ['Points outstanding', String(m.pointsOutstanding)],
          ...(m.pointsOwed > 0 ? ([['Points owed by members', String(m.pointsOwed)]] as Array<[string, string]>) : []),
          ['Store credit held', rm(m.creditOutstandingSen)],
        ]}
      />
    </Panel>
  );
}

const isSaleAlert = (f: { kind: string; detail: Record<string, unknown> }): boolean =>
  f.kind === 'sale_review' || (f.kind === 'approval_unverified' && [undefined, 'sale', 'own_discount'].includes(f.detail.action as string | undefined));

export function ProfitPanel({ profit, today }: { profit: DashboardData['profit']; today: string }) {
  return (
    <Panel title="Profit">
      <Figures
        rows={[
          ['Today', rm(profit.todaySen)],
          ['This week', rm(profit.weekSen)],
          ['This month', rm(profit.monthSen)],
        ]}
      />
      <p className="mt-2 text-xs text-ink-3">
        {`Sales less the cost of what was sold, net of refunds, up to ${formatDateDMY(today)}. Wastage is not subtracted. The week starts on Monday.`}
      </p>
    </Panel>
  );
}

export function LowStockPanel({ data, multi }: { data: DashboardData; multi: boolean }) {
  // A shop with more than one outlet says where.
  const itemName = (s: DashboardData['lowStock'][number]) => `${stockLabel(s)}${s.outletName && multi ? ` @ ${s.outletName}` : ''} (${s.sku})`;
  const ingredientName = (l: DashboardData['lowIngredients'][number]) => `${l.name}${multi ? ` @ ${l.outletName}` : ''}`;
  return (
    <Panel title="Low stock">
      {data.lowStock.length === 0 && data.negativeStock.length === 0 && data.lowIngredients.length === 0 && data.negativeIngredients.length === 0 ? (
        <Empty>Nothing is running low.</Empty>
      ) : (
        <>
          {data.negativeStock.length > 0 ? (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-danger">Below zero: check these counts</h3>
              <ul className="mt-1 space-y-1 text-sm">
                {data.negativeStock.map((s) => (
                  <li key={`${s.variantId}:${s.outletId ?? ''}`}>{`${itemName(s)}: ${s.onHand} on hand`}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {data.negativeIngredients.length > 0 ? (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-danger">Ingredients below zero: check these counts</h3>
              <ul aria-label="Ingredients below zero" className="mt-1 space-y-1 text-sm">
                {data.negativeIngredients.map((l) => (
                  <li key={`${l.ingredientId}:${l.outletId}`}>{`${ingredientName(l)}: ${formatIngredientQty(l.onHand, l.baseUnit)} on hand`}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {data.lowIngredients.length > 0 ? (
            <ul aria-label="Low ingredients" className="mb-3 space-y-1 text-sm">
              {data.lowIngredients.map((l) => (
                <li key={`${l.ingredientId}:${l.outletId}`}>{`${ingredientName(l)}: ${formatIngredientQty(l.onHand, l.baseUnit)} on hand, warns at ${formatIngredientQty(l.threshold, l.baseUnit)}`}</li>
              ))}
            </ul>
          ) : null}
          {data.lowStock.length > 0 ? (
            <ul className="space-y-1 text-sm">
              {data.lowStock.map((s) => (
                <li key={`${s.variantId}:${s.outletId ?? ''}`}>{`${itemName(s)}: ${s.available} available, warns at ${s.threshold}`}</li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </Panel>
  );
}

export function FlagsPanel({ flags, busyFlag, error, onResolve }: {
  flags: DashboardData['flags'];
  busyFlag: number | null;
  error: string | null;
  onResolve: (id: number) => void;
}) {
  return (
    <Panel title="Needs attention">
      {flags.length === 0 ? (
        <Empty>Nothing needs your attention.</Empty>
      ) : (
        <ul className="space-y-3 text-sm">
          {flags.some(isSaleAlert) ? (
            <li role="status" className="font-medium text-warn">
              {`${flags.filter(isSaleAlert).length} sale(s) to review`}
            </li>
          ) : null}
          {flags.map((f) => (
            <li key={f.id} className="flex items-start justify-between gap-3">
              <span>{describeFlag(f)}</span>
              <Button disabled={busyFlag === f.id} onClick={() => onResolve(f.id)}>
                Resolve
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error === null ? null : (
        <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      )}
    </Panel>
  );
}

export function TabletsPanel({ devices, now }: { devices: NonNullable<DashboardData['devices']>; now: Date }) {
  return (
    <Panel title="Tablets">
      {devices.length === 0 ? (
        <Empty>No tablets set up yet.</Empty>
      ) : (
        <ul className="space-y-2 text-sm">
          {devices.map((d) => (
            <li key={d.userId} className="flex justify-between gap-3">
              <span className="font-medium">{d.deviceId}</span>
              <span className="text-ink-2">{d.revokedAt !== null ? 'Revoked' : lastSyncedText(d, now)}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
