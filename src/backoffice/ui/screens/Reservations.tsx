import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatMyPhone, formatRM, mytInstant, RESERVATION_STATUS_LABELS, toMyt, type ReservationSettings, type ReservationStatus } from '../../../domain';
import { loadFloor, type DiningTable } from '../../services/floor';
import { actOnReservation, loadReservations, saveBoReservation, saveReservationSettings, type BoDeposit, type BoReservation } from '../../services/reservations';
import { Button, Chip, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { addDays } from '../../services/dashboardPeriod';
import { messageOf } from '../errors';
import { dayOf, timeOf } from './reservationTime';
import { ReservationForm, type Draft } from './ReservationForm';
import { DayTable, RowActions, WeekView, type SettleAction, type SettleKind } from './ReservationList';
import { ReservationSettingsPanel } from './ReservationSettingsPanel';

const STATUSES = Object.keys(RESERVATION_STATUS_LABELS) as ReservationStatus[];

interface Ask {
  title: string;
  body: string;
  run: () => Promise<void>;
}

/** Bookings by day or week, with their deposits. A cash deposit is refunded at the counter, never here. */
export function Reservations() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const today = toMyt(new Date()).dateISO;
  const [outletId, setOutlet] = useState<string | null>(null);
  const [status, setStatus] = useState<ReservationStatus | null>(null);
  const [view, setView] = useState<'day' | 'week'>('day');
  const [from, setFrom] = useState(today);
  const [data, setData] = useState<{ rows: BoReservation[]; settings: ReservationSettings } | null>(null);
  const [tables, setTables] = useState<DiningTable[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const to = view === 'day' ? from : addDays(from, 6);

  const reload = useCallback(async () => {
    setData(await loadReservations(deps, { from, to, outletId, status }));
  }, [deps, from, to, outletId, status]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  // Tables of every outlet: the list names them, and the form offers those of its own outlet.
  useEffect(() => {
    if (!outlets) return;
    let live = true;
    Promise.all(outlets.all.map((o) => loadFloor(deps, o.id))).then(
      (floors) => live && setTables(floors.flatMap((f) => f.tables)),
      (e: unknown) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, outlets]);

  async function act(run: () => Promise<void>): Promise<boolean> {
    setError(null);
    setBusy(true);
    try {
      await run();
      await reload();
      return true;
    } catch (e) {
      setError(messageOf(e));
      await reload().catch(() => {});
      return false;
    } finally {
      setBusy(false);
    }
  }

  const defaultOutlet = (): string | null => outletId ?? outlets?.all.find((o) => o.isDefault)?.id ?? null;

  const newDraft = (): Draft => ({
    outletId: defaultOutlet(), tableId: '', date: from, time: '19:00', name: '', phone: '', party: '2', note: '',
  });
  const editDraft = (r: BoReservation): Draft => ({
    id: r.id, outletId: r.outletId, tableId: r.tableId ?? '', date: dayOf(r.at), time: timeOf(r.at), name: r.name,
    phone: r.phone ? formatMyPhone(r.phone) : '', party: String(r.partySize), note: r.note,
  });

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const at = mytInstant(draft.date, draft.time);
    if (!at) return setError('Choose a date and time');
    const ok = await act(() => saveBoReservation(deps, {
      ...(draft.id ? { id: draft.id } : {}), outletId: draft.outletId, tableId: draft.tableId || null, name: draft.name,
      phone: draft.phone, partySize: Number(draft.party), at, note: draft.note,
    }));
    if (ok) setDraft(null);
  }

  const settle = (r: BoReservation, d: BoDeposit, kind: SettleKind, action: SettleAction) =>
    setAsk({
      title: kind === 'refund' ? 'Refund the deposit' : 'Keep the deposit',
      body: kind === 'refund'
        ? `Give ${r.name} ${formatRM(d.sen)} back by ${d.methodName}. Do that with ${d.methodName} yourself; this records it.`
        : `Keep ${formatRM(d.sen)} from ${r.name} as other income.`,
      run: () => actOnReservation(deps, { id: r.id, action, settle: kind, depositId: d.id }),
    });
  const simple = (r: BoReservation, action: 'no_show' | 'cancel') =>
    setAsk({
      title: action === 'no_show' ? 'No-show' : 'Cancel booking',
      body: action === 'no_show' ? `Mark ${r.name} as not arrived?` : `Cancel the booking of ${r.name}?`,
      run: () => actOnReservation(deps, { id: r.id, action }),
    });

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Reservations</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Bookings and their deposits. A deposit is money held for the customer: it becomes a sale only on the bill that uses it.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutlet} />
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <span>Status</span>
          <select aria-label="Status" className={`${inputClass} w-auto`} value={status ?? ''}
            onChange={(e) => setStatus((e.target.value || null) as ReservationStatus | null)}>
            <option value="">All</option>
            {STATUSES.map((s) => <option key={s} value={s}>{RESERVATION_STATUS_LABELS[s]}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <span>{view === 'day' ? 'Day' : 'Week from'}</span>
          <input type="date" aria-label="Date" className={`${inputClass} w-auto`} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </label>
        <div role="group" aria-label="View" className="flex gap-1.5">
          <Chip selected={view === 'day'} onClick={() => setView('day')}>Day</Chip>
          <Chip selected={view === 'week'} onClick={() => setView('week')}>Week</Chip>
        </div>
        <Button variant="primary" className="text-sm" onClick={() => setDraft(newDraft())}>New reservation</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}

      {draft ? (
        <ReservationForm
          draft={draft}
          onChange={setDraft}
          onSubmit={(e) => void save(e)}
          onClose={() => setDraft(null)}
          outlets={outlets}
          tables={tables}
          data={data}
          busy={busy}
        />
      ) : null}

      {data && view === 'day' ? (
        <DayTable
          rows={data.rows}
          outlets={outlets}
          tables={tables}
          actions={(r) => (
            <RowActions
              reservation={r}
              busy={busy}
              onEdit={() => setDraft(editDraft(r))}
              onSeat={() => void act(() => actOnReservation(deps, { id: r.id, action: 'seat' }))}
              onMark={(action) => simple(r, action)}
              onSettle={(deposit, kind, action) => settle(r, deposit, kind, action)}
            />
          )}
        />
      ) : null}

      {data && view === 'week' ? <WeekView rows={data.rows} from={from} onOpenDay={(d) => { setFrom(d); setView('day'); }} /> : null}

      {data ? <ReservationSettingsPanel settings={data.settings} busy={busy} onSave={(s) => act(() => saveReservationSettings(deps, s))} /> : null}
      {ask ? (
        <ConfirmDialog
          title={ask.title}
          body={ask.body}
          onCancel={() => setAsk(null)}
          onConfirm={() => {
            const run = ask.run;
            setAsk(null);
            void act(run);
          }}
        />
      ) : null}
    </section>
  );
}
