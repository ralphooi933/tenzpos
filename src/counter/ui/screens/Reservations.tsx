import { useCallback, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  activePaymentTypes, DEPOSIT_STATUS_LABELS, depositNeeded, formatDateDMY, formatDepositRows, formatMyPhone, formatRM, legacyKindOf, mytInstant,
  RESERVATION_STATUS_LABELS, tableClashes, toMyt, type PaymentType, type ReservationSettings, type Sen,
} from '../../../domain';
import type { LocalDeposit, LocalFloorTable, LocalReservation, Staff } from '../../db/schema';
import { ValidationError, NoOpenShiftError } from '../../services/errors';
import { findPaymentType, listPaymentTypes } from '../../services/paymentTypes';
import {
  closeReservation, depositSlip, listReservations, lookupPhone, RESERVATION_DAYS, reservationSettings, saveReservation,
  seatReservation, takeDeposit,
} from '../../services/reservations';
import { Badge, Button, Chip, errorBoxClass, inputClass } from '../../../ui';
import { ApproverPinDialog, useApproval } from '../components/Approval';
import { Dialog } from '../components/Dialog';
import { NumberPad } from '../components/NumberPad';
import { useDeps } from '../DepsContext';
import { printErrorMessage, usePrint } from '../PrintContext';
import { useSync } from '../SyncContext';
import { timeText } from '../pickupFormat';
import type { TableRound } from './Tables';

const DAY = 86_400_000;
const messageOf = (e: unknown): string =>
  e instanceof ValidationError || e instanceof NoOpenShiftError ? e.message : 'Something went wrong. Please try again.';
const tone = { booked: 'live', seated: 'success', no_show: 'warn', cancelled: 'neutral' } as const;

type Open =
  | { kind: 'edit'; row: LocalReservation | null; approvedBy?: string }
  | { kind: 'seat'; row: LocalReservation }
  | { kind: 'close'; row: LocalReservation; op: 'no_show' | 'cancel' | 'settle'; approvedBy?: string }
  | { kind: 'settle'; row: LocalReservation; op: 'no_show' | 'cancel' | 'settle'; settle: 'refund' | 'forfeit' }
  | { kind: 'deposit'; row: LocalReservation; approvedBy?: string }
  | { kind: 'slip'; row: LocalReservation; deposit: LocalDeposit; refunded: boolean };

export function Reservations({ staff, onSeated }: { staff: Staff; onSeated: (round: TableRound) => void }) {
  const deps = useDeps();
  const { transport } = useSync();
  const approval = useApproval(staff);
  const today = toMyt(deps.now()).dateISO;
  const [day, setDay] = useState(today);
  const [dialog, setDialog] = useState<Open | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phones, setPhones] = useState<Record<string, string>>({});
  const rows = useLiveQuery(() => listReservations(deps), [deps]);
  const settings = useLiveQuery(() => reservationSettings(deps), [deps]);
  const tables = useLiveQuery(() => deps.db.floorTables.toArray(), [deps]);

  const run = useCallback(async (job: () => Promise<void>) => {
    setError(null);
    try {
      await job();
    } catch (e) {
      setDialog(null);
      setError(messageOf(e));
    }
  }, []);

  if (!rows || !settings || !tables) return null;

  const days = Array.from({ length: RESERVATION_DAYS + 1 }, (_, i) => toMyt(new Date(deps.now().getTime() + i * DAY)).dateISO);
  const onDay = rows.filter((r) => toMyt(new Date(r.at)).dateISO === day);
  // Money still held on a booking of an earlier day is not forgotten.
  const owing = rows.filter((r) => toMyt(new Date(r.at)).dateISO < today && r.deposits.some((d) => d.status === 'held'));
  const tableName = (id: string | null): string => tables.find((t) => t.id === id)?.name ?? '';

  async function seat(row: LocalReservation, tableId: string | null) {
    await run(async () => {
      const seated = await seatReservation(deps, { id: row.id, staffId: staff.id, tableId });
      setDialog(null);
      const table = tables!.find((t) => t.id === seated.tableId);
      if (!table) return;
      const order = await deps.db.openOrders.where('status').equals('open').filter((o) => o.tableId === table.id).first();
      onSeated({ tableId: table.id, orderId: order?.id ?? null, tableName: table.name });
    });
  }

  const onSeatClick = (row: LocalReservation) => {
    if (row.tableId === null && tables.length > 0) setDialog({ kind: 'seat', row });
    else void seat(row, row.tableId);
  };

  const by = (a: Staff | null) => (a ? { approvedBy: a.id } : {});
  const edit = (row: LocalReservation | null) =>
    approval.require('reservations', (a) => setDialog({ kind: 'edit', row, ...by(a) }));

  const closeWith = (row: LocalReservation, op: 'no_show' | 'cancel') => {
    // With a deposit held, the manager's PIN is asked after choosing what happens to the money.
    if (row.deposits.some((d) => d.status === 'held')) setDialog({ kind: 'close', row, op });
    else approval.require('reservations', (a) => setDialog({ kind: 'close', row, op, ...by(a) }));
  };

  async function finishClose(row: LocalReservation, op: 'no_show' | 'cancel' | 'settle', approvedBy?: string, settle?: 'refund' | 'forfeit') {
    await run(async () => {
      const held = row.deposits.find((d) => d.status === 'held');
      await closeReservation(deps, {
        id: row.id, staffId: staff.id, op, ...(settle ? { settle } : {}), ...(approvedBy ? { approvedBy } : {}),
      });
      setDialog(settle === 'refund' && held ? { kind: 'slip', row, deposit: held, refunded: true } : null);
    });
  }

  const card = (r: LocalReservation) => {
    const held = r.deposits.find((d) => d.status === 'held');
    const open = r.status === 'booked';
    return (
      <li key={r.id} aria-label={`${timeText(r.at)} ${r.name}`} className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-2xl font-bold tabular-nums">{timeText(r.at)}</p>
          <p className="text-xl font-bold">{r.name}</p>
          <p className="text-lg text-ink-2">{r.partySize} pax</p>
          {r.tableId && <p className="text-lg text-ink-2">Table {tableName(r.tableId)}</p>}
          <Badge tone={tone[r.status]}>{RESERVATION_STATUS_LABELS[r.status]}</Badge>
          {r.deposits.map((d) => (
            <Badge key={d.id} tone={d.status === 'held' ? 'warn' : 'neutral'}>
              Deposit {formatRM(d.sen)}: {DEPOSIT_STATUS_LABELS[d.status]}
            </Badge>
          ))}
        </div>
        <p className="mt-1 text-ink-2">
          {phones[r.id] ? formatMyPhone(phones[r.id]!) : r.phoneMask}
          {r.note ? ` · ${r.note}` : ''}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {(r.status === 'booked' || r.status === 'no_show') && (
            <Button variant="primary" onClick={() => onSeatClick(r)}>Seat</Button>
          )}
          {open && (
            <Button onClick={() => edit(r)}>Edit</Button>
          )}
          {(open || r.status === 'seated') && !held && (
            <Button
              onClick={() => approval.require('reservations', (a) => setDialog({ kind: 'deposit', row: r, ...by(a) }))}
            >
              Take deposit
            </Button>
          )}
          {held && <Button onClick={() => setDialog({ kind: 'slip', row: r, deposit: held, refunded: false })}>Deposit receipt</Button>}
          {open && <Button onClick={() => closeWith(r, 'no_show')}>No-show</Button>}
          {(open || r.status === 'seated' || r.status === 'no_show') && <Button onClick={() => closeWith(r, 'cancel')}>Cancel booking</Button>}
          {held && (r.status === 'cancelled' || r.status === 'no_show') && (
            <Button onClick={() => setDialog({ kind: 'close', row: r, op: 'settle' })}>Refund or keep deposit</Button>
          )}
          {r.phoneMask && !phones[r.id] && (
            <Button
              variant="ghost"
              onClick={() =>
                approval.require('reservations', (a) =>
                  void run(async () => {
                    const phone = await lookupPhone(transport, r.id, a?.id ?? staff.id);
                    if (phone) setPhones((p) => ({ ...p, [r.id]: phone }));
                  }))
              }
            >
              Show phone
            </Button>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="px-6 py-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Reservations</h1>
        <Button variant="primary" onClick={() => edit(null)}>
          New reservation
        </Button>
      </div>
      <div role="group" aria-label="Day" className="mt-3 flex flex-wrap gap-2">
        {days.map((d, i) => (
          <Chip key={d} selected={d === day} onClick={() => setDay(d)}>
            {i === 0 ? 'Today' : formatDateDMY(d).slice(0, 5)}
          </Chip>
        ))}
      </div>
      <p role="alert" className={`mt-2 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>{error}</p>
      {onDay.length === 0 ? <p className="text-ink-2">No reservations on this day.</p> : null}
      <ul className="mt-2 flex flex-col gap-3">{onDay.map(card)}</ul>
      {owing.length > 0 && (
        <section aria-label="Deposits still held" className="mt-6">
          <h2 className="text-lg font-bold">Deposits still held from earlier days</h2>
          <ul className="mt-2 flex flex-col gap-3">{owing.map(card)}</ul>
        </section>
      )}
      {approval.dialog}
      {dialog?.kind === 'edit' && (
        <EditDialog
          row={dialog.row}
          day={day}
          days={days}
          rows={rows}
          tables={tables}
          settings={settings}
          onClose={() => setDialog(null)}
          onSave={async (form) => {
            await saveReservation(deps, { ...form, staffId: staff.id, ...(dialog.approvedBy ? { approvedBy: dialog.approvedBy } : {}) });
            setDay(toMyt(new Date(form.at)).dateISO);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === 'seat' && (
        <Dialog title={`Seat ${dialog.row.name}`} onClose={() => setDialog(null)}>
          <p className="mb-3 text-ink-2">Choose the table.</p>
          <div className="grid grid-cols-3 gap-2">
            {tables.map((t) => (
              <Button key={t.id} size="lg" onClick={() => void seat(dialog.row, t.id)}>Table {t.name}</Button>
            ))}
          </div>
        </Dialog>
      )}
      {dialog?.kind === 'close' && (
        <Dialog
          title={dialog.op === 'no_show' ? 'No-show' : dialog.op === 'cancel' ? 'Cancel booking' : 'Deposit'}
          onClose={() => setDialog(null)}
        >
          {(() => {
            const held = dialog.row.deposits.find((d) => d.status === 'held');
            if (!held) {
              return (
                <>
                  <p className="mb-4 text-lg text-ink-2">
                    {dialog.op === 'no_show' ? `Mark ${dialog.row.name} as not arrived?` : `Cancel the booking of ${dialog.row.name}?`}
                  </p>
                  <Button variant="primary" size="lg" onClick={() => void finishClose(dialog.row, dialog.op, dialog.approvedBy)}>Yes</Button>
                </>
              );
            }
            return (
              <>
                <p className="mb-4 text-lg text-ink-2">
                  {formatRM(held.sen)} is held. A manager chooses: give it back the way it was paid, or keep it.
                </p>
                <div className="flex gap-3">
                  <Button size="lg" onClick={() => setDialog({ ...dialog, kind: 'settle', settle: 'refund' })}>Refund deposit</Button>
                  <Button size="lg" onClick={() => setDialog({ ...dialog, kind: 'settle', settle: 'forfeit' })}>Keep deposit</Button>
                </div>
              </>
            );
          })()}
        </Dialog>
      )}
      {dialog?.kind === 'settle' && (
        <ApproverPinDialog
          permission={['reservations', 'refund']}
          title={dialog.settle === 'refund' ? 'Allow the refund' : 'Allow keeping the deposit'}
          onCancel={() => setDialog(null)}
          onApproved={(a) => void finishClose(dialog.row, dialog.op, a.id, dialog.settle)}
        />
      )}
      {dialog?.kind === 'deposit' && (
        <DepositDialog
          row={dialog.row}
          settings={settings}
          onClose={() => setDialog(null)}
          onTake={async (sen, method, paymentRef) => {
            const d = await takeDeposit(deps, {
              id: dialog.row.id, staffId: staff.id, sen, method, paymentRef, ...(dialog.approvedBy ? { approvedBy: dialog.approvedBy } : {}),
            });
            setDialog({ kind: 'slip', row: dialog.row, deposit: d, refunded: false });
          }}
        />
      )}
      {dialog?.kind === 'slip' && (
        <SlipDialog staff={staff} row={dialog.row} deposit={dialog.deposit} refunded={dialog.refunded} onDone={() => setDialog(null)} />
      )}
    </div>
  );
}

function EditDialog({
  row, day, days, rows, tables, settings, onSave, onClose,
}: {
  row: LocalReservation | null;
  day: string;
  days: string[];
  rows: LocalReservation[];
  tables: LocalFloorTable[];
  settings: ReservationSettings;
  onSave: (f: { id?: string; tableId: string | null; name: string; phone: string; partySize: number; at: string; note: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [date, setDate] = useState(row ? toMyt(new Date(row.at)).dateISO : day);
  const [at, setAt] = useState(row ? timeText(row.at) : '19:00');
  const [name, setName] = useState(row?.name ?? '');
  const [phone, setPhone] = useState('');
  const [party, setParty] = useState(String(row?.partySize ?? 2));
  const [tableId, setTableId] = useState(row?.tableId ?? '');
  const [note, setNote] = useState(row?.note ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const instant = mytInstant(date, at);
  const size = Number(party);
  const clashes = instant ? tableClashes(rows, { id: row?.id, tableId: tableId || null, at: instant }, settings.sittingMinutes) : [];
  const field = `${inputClass} w-full text-lg`;

  return (
    <Dialog title={row ? 'Edit reservation' : 'New reservation'} size="lg" onClose={onClose}>
      <form
        className="grid grid-cols-2 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          if (!instant) return setError('Choose a date and time');
          setBusy(true);
          onSave({ ...(row ? { id: row.id } : {}), tableId: tableId || null, name, phone, partySize: size, at: instant, note }).catch((x) => {
            setError(messageOf(x));
            setBusy(false);
          });
        }}
      >
        <label>Date
          <select className={field} value={date} onChange={(e) => setDate(e.target.value)}>
            {days.map((d) => <option key={d} value={d}>{formatDateDMY(d)}</option>)}
          </select>
        </label>
        <label>Time
          <input type="time" className={field} value={at} onChange={(e) => setAt(e.target.value)} />
        </label>
        <label>Name
          <input className={field} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>Phone
          <input
            className={field} inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)}
            placeholder={row?.phoneMask ?? 'Optional'}
          />
        </label>
        <label>People
          <input className={field} inputMode="numeric" value={party} onChange={(e) => setParty(e.target.value.replace(/\D/g, ''))} />
        </label>
        <label>Table
          <select className={field} value={tableId} onChange={(e) => setTableId(e.target.value)}>
            <option value="">Not chosen</option>
            {tables.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label className="col-span-2">Note
          <input className={field} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {clashes.length > 0 && (
          <p role="status" className="col-span-2 rounded-xl bg-warn/15 p-3 text-lg">
            That table is also booked for {clashes.map((c) => `${c.name} at ${timeText(c.at)}`).join(', ')}. You can still save.
          </p>
        )}
        {depositNeeded(size, settings) && (
          <p className="col-span-2 rounded-xl bg-sunk p-3 text-lg">
            A party of {size} should leave a deposit
            {settings.defaultDepositSen > 0 ? ` of ${formatRM(settings.defaultDepositSen)}` : ''}. Take it after saving.
          </p>
        )}
        <p role="alert" className={`col-span-2 min-h-6 ${error ? errorBoxClass : ''}`}>{error}</p>
        <Button type="submit" variant="primary" size="lg" disabled={busy} className="col-span-2">Save</Button>
      </form>
    </Dialog>
  );
}

function DepositDialog({
  row, settings, onTake, onClose,
}: {
  row: LocalReservation;
  settings: ReservationSettings;
  onTake: (sen: Sen, method: string, paymentRef: string) => Promise<void>;
  onClose: () => void;
}) {
  const deps = useDeps();
  const types: PaymentType[] = activePaymentTypes((useLiveQuery(() => listPaymentTypes(deps), [deps]) ?? []).filter((t) => t.kind !== 'store_credit'));
  const [sen, setSen] = useState<Sen>(settings.defaultDepositSen);
  const [method, setMethod] = useState<string | null>(null);
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const type = types.find((t) => t.id === method);
  const cash = method !== null && (type?.kind ?? legacyKindOf(method)) === 'cash';
  return (
    <Dialog title={`Deposit from ${row.name}`} size="lg" onClose={busy ? undefined : onClose}>
      <div className="flex gap-6 max-sm:flex-col">
        <div className="flex flex-1 flex-col gap-3">
          <p data-testid="deposit-amount" className="text-5xl font-bold tabular-nums">{formatRM(sen)}</p>
          <div role="group" aria-label="Payment method" className="grid grid-cols-2 gap-2">
            {types.map((t) => (
              <Chip key={t.id} selected={method === t.id} onClick={() => setMethod(t.id)} className="min-h-16 text-lg font-bold">
                {t.name}
              </Chip>
            ))}
          </div>
          {!cash && (
            <input
              aria-label={type?.needsReference ? 'Reference' : 'Reference (optional)'}
              placeholder={type?.needsReference ? 'Reference (required)' : 'Reference (optional)'}
              className={`${inputClass} w-full text-lg`} maxLength={60} value={ref} onChange={(e) => setRef(e.target.value)}
            />
          )}
          <p role="alert" className={`min-h-6 ${error ? errorBoxClass : ''}`}>{error}</p>
          <Button
            variant="primary" size="xl" disabled={busy || sen <= 0 || method === null}
            onClick={() => {
              setBusy(true);
              onTake(sen, method!, ref).catch((e) => {
                setError(messageOf(e));
                setBusy(false);
              });
            }}
          >
            Take deposit
          </Button>
        </div>
        <div className="w-80 max-sm:w-full [&>[data-testid=number-pad]]:w-full">
          <NumberPad value={sen} onChange={setSen} disabled={busy} />
        </div>
      </div>
    </Dialog>
  );
}

/** The deposit (or refund) slip, with Print. */
function SlipDialog({
  staff, row, deposit, refunded, onDone,
}: {
  staff: Staff;
  row: LocalReservation;
  deposit: LocalDeposit;
  refunded: boolean;
  onDone: () => void;
}) {
  const deps = useDeps();
  const print = usePrint();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const slip = useLiveQuery(() => depositSlip(deps, row, deposit, staff.name, refunded), [deps, row, deposit, staff, refunded]);
  const type = useLiveQuery(() => findPaymentType(deps, deposit.method), [deps, deposit.method]);
  const cash = (type?.kind ?? legacyKindOf(deposit.method)) === 'cash';
  if (!slip) return null;
  return (
    <Dialog title={refunded ? 'Deposit refunded' : 'Deposit receipt'} onClose={onDone}>
      <p className="mb-3 text-lg text-ink-2">
        {refunded ? `Give back ${formatRM(deposit.sen)} by ${slip.paymentName}.` : `${formatRM(deposit.sen)} held for ${row.name}.`}
      </p>
      <pre data-testid="deposit-slip" className="mx-auto mb-4 w-fit max-w-full overflow-x-auto rounded-xl bg-sunk p-4 font-mono text-sm">
        {formatDepositRows(slip, 32).map((r) => r.text).join('\n')}
      </pre>
      {error && <p role="alert" className={`mb-3 ${errorBoxClass}`}>{error}</p>}
      <div className="flex gap-3">
        <Button
          size="lg" disabled={busy} className="flex-1"
          onClick={() => {
            setBusy(true);
            setError(null);
            print.printDeposit(slip, { openDrawer: cash })
              .catch((e) => setError(printErrorMessage(e)))
              .finally(() => setBusy(false));
          }}
        >
          Print
        </Button>
        <Button variant="primary" size="lg" onClick={onDone} className="flex-1">Done</Button>
      </div>
    </Dialog>
  );
}
