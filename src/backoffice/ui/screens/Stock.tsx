import { useCallback, useEffect, useMemo, useState } from 'react';
import { lastSyncedText } from '../../services/dashboard';
import { listDevices, type DeviceRow } from '../../services/devices';
import { listStaff, type StaffRow } from '../../services/staff';
import { loadStock, loadStockByOutlet, type StockRow, stockLabel } from '../../services/stock';
import { useBoDeps } from '../BoDepsContext';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';
import { StockAdjustPanel } from './StockAdjustPanel';

export function Stock() {
  const deps = useBoDeps();
  const [rows, setRows] = useState<StockRow[] | null>(null);
  const [owners, setOwners] = useState<StaffRow[]>([]);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [byOutlet, setByOutlet] = useState<StockRow[]>([]);
  const multi = outlets?.multi === true;
  // "All outlets" shows the shop total with each outlet's share under it; one outlet shows that outlet's stock alone.
  const only = multi ? outletId : null;

  const reload = useCallback(async () => {
    const [stock, staff, tablets, perOutlet] = await Promise.all([
      only ? loadStockByOutlet(deps, only) : loadStock(deps),
      listStaff(deps),
      // Tablet status is advice: the stock list still shows when it cannot be read.
      listDevices(deps).catch(() => [] as DeviceRow[]),
      multi ? loadStockByOutlet(deps) : Promise.resolve([] as StockRow[]),
    ]);
    setRows(stock);
    setByOutlet(perOutlet);
    setDevices(tablets.filter((d) => d.revokedAt === null));
    setOwners(staff.filter((s) => s.role === 'owner' && s.active));
  }, [deps, only, multi]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  // Each item's "Outlet: on hand" line, in the shop's own order of outlets (the default first), not alphabetical.
  const byOutletText = useMemo(() => {
    const at = new Map(outlets?.all.map((o, i) => [o.id, i]));
    const byVariant = new Map<string, StockRow[]>();
    for (const b of byOutlet) {
      const of = byVariant.get(b.variantId);
      if (of) of.push(b);
      else byVariant.set(b.variantId, [b]);
    }
    return new Map(
      [...byVariant].map(([id, of]) => [
        id,
        of
          .sort((x, y) => (at.get(x.outletId!) ?? -1) - (at.get(y.outletId!) ?? -1))
          .map((b) => `${b.outletName}: ${b.onHand}`)
          .join(' · '),
      ]),
    );
  }, [byOutlet, outlets]);

  if (!rows) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Stock</h1>
        {error ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {error}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  const shown = rows.filter((r) => showInactive || r.active || r.onHand !== 0 || r.variantId === selected);
  const current = rows.find((r) => r.variantId === selected) ?? null;

  return (
    <section>
      <div className="flex items-center justify-between">
        <h1 className="text-[26px] font-[750] tracking-tight">Stock</h1>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" className="size-5" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          Show inactive items with no stock
        </label>
      </div>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      {devices.length > 0 ? (
        <ul aria-label="Tablets" className="mt-2 space-y-1 text-sm">
          {devices.map((d) => (
            <li key={d.userId} className="flex gap-3">
              <span className="font-medium">{d.deviceId}</span>
              <span className="text-ink-2">{lastSyncedText(d, deps.now())}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <table className="mt-3 w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
            <th className="py-2 font-medium">Item</th>
            <th className="text-right tabular-nums">On hand</th>
            <th className="text-right tabular-nums">Reserved</th>
            <th className="text-right tabular-nums">Available</th>
            <th className="text-right tabular-nums">Low-stock level</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr
              key={r.variantId}
              data-low={String(r.low)}
              className={`border-b border-line-soft hover:bg-surface ${r.low ? 'bg-warn/10' : ''}`}
            >
              <td className="py-2">
                {stockLabel(r)} <span className="text-xs text-ink-3">{r.sku}</span>
                {r.negative ? (
                  <span className="ml-2"><Badge tone="danger">Negative stock</Badge></span>
                ) : null}
                {r.madeToOrder ? <span className="ml-2 text-xs text-ink-3">made to order</span> : null}
                {!r.active ? <span className="ml-2 text-xs text-ink-3">inactive</span> : null}
                {multi && !only ? (
                  <p aria-label={`${stockLabel(r)} by outlet`} className="text-xs text-ink-3">
                    {byOutletText.get(r.variantId)}
                  </p>
                ) : null}
              </td>
              <td className="text-right tabular-nums">{r.onHand}</td>
              <td className="text-right tabular-nums">{r.reserved}</td>
              <td className="text-right tabular-nums">{r.available}</td>
              <td className="text-right tabular-nums">{r.threshold}</td>
              <td className="text-right">
                <Button aria-label={`Adjust ${stockLabel(r)}`} onClick={() => setSelected(r.variantId)} className="text-sm">
                  Adjust
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {current ? (
        <StockAdjustPanel
          key={current.variantId}
          row={current}
          outlets={outlets}
          breakdown={byOutlet.filter((b) => b.variantId === current.variantId)}
          startOutletId={only}
          owners={owners}
          devices={devices}
          onReload={reload}
          onDone={async () => {
            setSelected(null);
            await reload();
          }}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </section>
  );
}
