import { useCallback, useEffect, useMemo, useState } from 'react';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { toMyt } from '../../../domain';
import type { CatalogData } from '../../services/catalog';
import { loadCatalog } from '../../services/catalog';
import {
  listPreorderConflicts,
  listPreorders,
  updatePreorder,
  type PreorderConflict,
  type PreorderOutcome,
  type PreorderRow,
} from '../../services/preorders';
import { listStaff, type StaffRow } from '../../services/staff';
import { useBoDeps } from '../BoDepsContext';
import { Button, Chip, errorBoxClass } from '../../../ui';
import { addDays } from '../../services/dashboardPeriod';
import { CHANGED_ELSEWHERE, messageOf } from '../errors';
import { NewPreorder } from './NewPreorder';
import { CancelPanel, EditPanel } from './PreorderForms';
import { PreorderTable } from './PreorderTable';

type Tab = 'today' | 'upcoming' | 'past' | 'cancelled';

function rangeFor(tab: Tab, today: string): { from?: string; to?: string } {
  if (tab === 'cancelled') return {};
  if (tab === 'today') return { from: today, to: today };
  if (tab === 'upcoming') return { from: addDays(today, 1) };
  return { to: addDays(today, -1) };
}

export function Preorders() {
  const deps = useBoDeps();
  const today = toMyt(deps.now()).dateISO;
  const [tab, setTab] = useState<Tab>('today');
  const [rows, setRows] = useState<PreorderRow[] | null>(null);
  const [conflicts, setConflicts] = useState<PreorderConflict[]>([]);
  const [owners, setOwners] = useState<StaffRow[]>([]);
  const [staffNames, setStaffNames] = useState<Map<string, string>>(new Map());
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const filterOutlet = outlets?.multi ? outletId : null;

  const reload = useCallback(async () => {
    const [list, flags] = await Promise.all([
      listPreorders(deps, { ...rangeFor(tab, today), status: tab === 'cancelled' ? ['cancelled'] : undefined, outletId: filterOutlet }),
      listPreorderConflicts(deps),
    ]);
    setRows(list);
    setConflicts(flags);
  }, [deps, tab, today, filterOutlet]);

  useEffect(() => {
    let live = true;
    Promise.all([listStaff(deps), loadCatalog(deps)])
      .then(([staff, cat]) => {
        if (!live) return;
        setStaffNames(new Map(staff.map((s) => [s.id, s.name])));
        setOwners(staff.filter((s) => s.role === 'owner' && s.active));
        setCatalog(cat);
      })
      .catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps]);

  useEffect(() => {
    setRows(null);
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  const flagged = useMemo(() => new Set(conflicts.map((c) => c.preorderId)), [conflicts]);

  /** Applies an outcome: a conflict reloads the list and says so; the edit form reopens on the new values. */
  async function settle(outcome: PreorderOutcome, closeAfter: boolean) {
    const conflict = outcome.status === 'conflict';
    setNotice(conflict ? CHANGED_ELSEWHERE : null);
    if (!conflict && closeAfter) {
      setEditing(null);
      setCancelling(null);
    }
    await reload();
  }

  async function run(action: () => Promise<PreorderOutcome>, closeAfter = true) {
    setBusy(true);
    setError(null);
    try {
      await settle(await action(), closeAfter);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const tabs: Array<[Tab, string]> = [
    ['today', 'Today'],
    ['upcoming', 'Upcoming'],
    ['past', 'Past'],
    ['cancelled', 'Cancelled'],
  ];
  const editRow = rows?.find((r) => r.id === editing) ?? null;
  const cancelRow = rows?.find((r) => r.id === cancelling) ?? null;

  return (
    <section>
      <div className="flex items-center justify-between">
        <h1 className="text-[26px] font-[750] tracking-tight">Pre-orders</h1>
        <Button variant={showNew ? 'secondary' : 'primary'} onClick={() => { setShowNew(true); setReceipt(null); }} className="text-sm">
          New pre-order
        </Button>
      </div>

      <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} className="mt-3" />

      <div role="tablist" aria-label="Pre-order dates" className="mt-3 flex gap-2">
        {tabs.map(([key, name]) => (
          <Chip
            key={key}
            role="tab"
            aria-selected={tab === key}
            aria-pressed={undefined}
            selected={tab === key}
            onClick={() => { setTab(key); setEditing(null); setCancelling(null); setNotice(null); }}
          >
            {name}
          </Chip>
        ))}
      </div>

      {receipt ? (
        <p role="status" className="mt-2 rounded-xl bg-success/10 px-3 py-2 text-success ring-1 ring-success/40">
          Saved. Receipt {receipt}
        </p>
      ) : null}
      {notice ? (
        <p role="alert" className="mt-2 rounded-xl bg-warn/10 px-3 py-2 text-warn ring-1 ring-warn/40">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}

      {showNew && catalog ? (
        <NewPreorder
          catalog={catalog}
          staffId={owners[0]?.id ?? ''}
          today={today}
          outlets={outlets}
          startOutletId={filterOutlet}
          onClose={() => setShowNew(false)}
          onSaved={async (receiptNo) => {
            setShowNew(false);
            setReceipt(receiptNo);
            await reload();
          }}
        />
      ) : null}

      {rows === null ? (
        <p className="mt-3 text-ink-2">Loading...</p>
      ) : (
        <PreorderTable
          rows={rows}
          today={today}
          outlets={outlets}
          flagged={flagged}
          staffNames={staffNames}
          busy={busy}
          onStatus={(r, status) => void run(() => updatePreorder(deps, r.id, r.version, { status }), false)}
          onEdit={(r) => { setEditing(r.id); setCancelling(null); setNotice(null); }}
          onCancel={(r) => { setCancelling(r.id); setEditing(null); setNotice(null); }}
        />
      )}

      {editRow ? (
        <EditPanel
          key={`${editRow.id}:${editRow.version}`}
          row={editRow}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(patch) => run(() => updatePreorder(deps, editRow.id, editRow.version, patch))}
        />
      ) : null}
      {cancelRow ? (
        <CancelPanel
          key={`${cancelRow.id}:${cancelRow.version}`}
          row={cancelRow}
          owners={owners}
          onClose={() => setCancelling(null)}
          onDone={(outcome) => settle(outcome, true)}
        />
      ) : null}
    </section>
  );
}
