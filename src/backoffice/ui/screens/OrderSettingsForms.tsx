import { useEffect, useState, type FormEvent } from 'react';
import { formatDateDMY } from '../../../domain/time';
import { ORDER_TYPE_LABELS, ORDER_TYPES, type OrderType } from '../../../domain';
import { formatBp } from '../../format';
import { isIsoDay, loadClosedDays, loadOrderSettings, saveClosedDays, saveOrderSettings, type ClosedDays, type OrderSettings } from '../../services/settings';
import { useBoDeps } from '../BoDepsContext';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';
import { parseRate } from './parseRate';
import { Section } from './SettingsSection';

/** Order types and the service charge. Saved on their own, like the operating days. */
export function OrderTypesForm() {
  const deps = useBoDeps();
  const [form, setForm] = useState<OrderSettings | null>(null);
  const [was, setWas] = useState<OrderSettings | undefined>(undefined);
  const [rate, setRate] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    loadOrderSettings(deps)
      .then((o) => {
        if (!live) return;
        setForm(o);
        setWas(o);
        setRate(formatBp(o.serviceChargeBp));
      })
      .catch((e: unknown) => {
        if (live) setLoadError(reasonOf(e));
      });
    return () => {
      live = false;
    };
  }, [deps]);

  const changed = () => {
    setSaved(false);
    setSaveError(null);
  };
  const edit = (patch: Partial<OrderSettings>) => {
    changed();
    setForm((f) => (f ? { ...f, ...patch } : f));
  };
  const toggled = (list: OrderType[], t: OrderType, on: boolean): OrderType[] =>
    ORDER_TYPES.filter((x) => (x === t ? on : list.includes(x)));
  const rateBp = parseRate(rate);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    changed();
    if (rateBp === null) {
      setSaveError('Enter the service charge as a percentage, for example 10 (0 for none)');
      return;
    }
    setBusy(true);
    try {
      await saveOrderSettings(deps, { ...form, serviceChargeBp: rateBp }, was);
      setWas(await loadOrderSettings(deps));
      setSaved(true);
    } catch (err) {
      setSaveError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  const boxes = (label: string, list: OrderType[], key: 'orderTypes' | 'serviceChargeOrderTypes') => (
    <div role="group" aria-label={label} className="flex flex-wrap gap-4">
      {ORDER_TYPES.map((t) => (
        <label key={t} className="flex min-h-11 items-center gap-2 text-sm font-medium text-ink-2">
          <input type="checkbox" checked={list.includes(t)} onChange={(e) => edit({ [key]: toggled(list, t, e.target.checked) })} />
          {ORDER_TYPE_LABELS[t]}
        </label>
      ))}
    </div>
  );

  return (
    <form aria-label="Order types form" onSubmit={(e) => void submit(e)} className="mt-4 max-w-2xl">
      <Section title="Order types and service charge">
        {loadError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {loadError}
          </p>
        ) : null}
        {form ? (
          <>
            <p className="text-sm text-ink-2">
              The order types you take. With more than takeaway on, the counter asks for the type and gives each sale a queue number.
            </p>
            {boxes('Order types', form.orderTypes, 'orderTypes')}
            <Field label="Service charge (%)">
              <input
                className={inputClass}
                inputMode="decimal"
                value={rate}
                onChange={(e) => {
                  changed();
                  setRate(e.target.value);
                }}
              />
            </Field>
            <p className="text-sm text-ink-2">Added to the bill after discounts. 0 means no service charge.</p>
            <h3 className="text-xs font-bold uppercase tracking-wide text-ink-3">Charge it on</h3>
            {boxes('Service charge applies to', form.serviceChargeOrderTypes, 'serviceChargeOrderTypes')}
            <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-ink-2">
              <input type="checkbox" checked={form.sstOnServiceCharge} onChange={(e) => edit({ sstOnServiceCharge: e.target.checked })} />
              Charge SST on the service charge
            </label>
            <p className="text-sm text-ink-2">
              Uses your SST rate, and only while SST is on. Check the current Customs rule before switching this on.
            </p>
          </>
        ) : loadError ? null : (
          <p className="text-sm text-ink-2">Loading...</p>
        )}
        {saveError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {saveError}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={busy || !form} className="text-sm">
            Save order types
          </Button>
          {saved ? (
            <span role="status" className="text-sm text-success">
              Order types saved
            </span>
          ) : null}
        </div>
      </Section>
    </form>
  );
}

/** Monday first; the value is the weekday number the server stores (0 = Sunday). */
const WEEKDAYS: ReadonlyArray<{ day: number; name: string }> = [
  { day: 1, name: 'Monday' },
  { day: 2, name: 'Tuesday' },
  { day: 3, name: 'Wednesday' },
  { day: 4, name: 'Thursday' },
  { day: 5, name: 'Friday' },
  { day: 6, name: 'Saturday' },
  { day: 0, name: 'Sunday' },
];

/**
 * Operating days (ticked = open) and one-off closed dates. Saved on their own, like the report settings.
 * The server stores the weekdays that are closed, so the ticks are inverted here and only here.
 */
export function OperatingDaysForm() {
  const deps = useBoDeps();
  const [loaded, setLoaded] = useState(false);
  const [was, setWas] = useState<ClosedDays | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [holidays, setHolidays] = useState<string[]>([]);
  const [holidayText, setHolidayText] = useState('');
  const [holidayError, setHolidayError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    loadClosedDays(deps)
      .then((d: ClosedDays) => {
        if (!live) return;
        setWeekdays(d.closedWeekdays);
        setHolidays(d.holidays);
        setWas(d);
        setLoaded(true);
      })
      .catch((e: unknown) => {
        if (live) setLoadError(reasonOf(e));
      });
    return () => {
      live = false;
    };
  }, [deps]);

  const changed = () => {
    setSaved(false);
    setSaveError(null);
  };
  /** `open` is the new tick state: ticked removes the day from the closed list. */
  const toggleDay = (day: number, open: boolean) => {
    changed();
    setWeekdays((prev) => (open ? prev.filter((d) => d !== day) : [...prev.filter((d) => d !== day), day]));
  };

  function addHoliday() {
    const date = holidayText.trim();
    if (!isIsoDay(date)) {
      setHolidayError('Choose the closed date');
      return;
    }
    setHolidayError(null);
    changed();
    setHolidays((prev) => (prev.includes(date) ? prev : [...prev, date].sort()));
    setHolidayText('');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    changed();
    setBusy(true);
    try {
      await saveClosedDays(deps, { closedWeekdays: weekdays, holidays }, was);
      setWas(await loadClosedDays(deps));
      setSaved(true);
    } catch (err) {
      setSaveError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Operating days form" onSubmit={(e) => void submit(e)} className="mt-4 max-w-2xl">
      <Section title="Operating days">
        {loadError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {loadError}
          </p>
        ) : null}
        <p className="text-sm text-ink-2">
          Operating days — the days the shop is open. Pre-order pickups can only be booked on these days.
        </p>
        {loaded ? (
          <>
            <div role="group" aria-label="Operating days" className="flex flex-wrap gap-4">
              {WEEKDAYS.map((w) => (
                <label key={w.day} className="flex min-h-11 items-center gap-2 text-sm font-medium text-ink-2">
                  <input
                    type="checkbox"
                    checked={!weekdays.includes(w.day)}
                    onChange={(e) => toggleDay(w.day, e.target.checked)}
                  />
                  {w.name}
                </label>
              ))}
            </div>
            <h3 className="text-xs font-bold uppercase tracking-wide text-ink-3">Closed dates (holidays)</h3>
            <p className="text-sm text-ink-2">One-off dates the shop is closed. The next operating day is used instead.</p>
            <div className="grid grid-cols-[1fr_auto] items-end gap-2">
              <Field label="Closed date" error={holidayError}>
                <DateField className={dateBoxClass} value={holidayText} onChange={setHolidayText} />
              </Field>
              <Button onClick={addHoliday} className="text-sm">
                Add closed date
              </Button>
            </div>
            <ul aria-label="Closed dates" className="flex flex-col gap-1 text-sm">
              {holidays.map((h) => (
                <li key={h} className="flex items-center justify-between border-b border-line-soft py-1">
                  <span>{formatDateDMY(h)}</span>
                  <Button
                    aria-label={`Remove ${formatDateDMY(h)}`}
                    onClick={() => {
                      changed();
                      setHolidays((prev) => prev.filter((x) => x !== h));
                    }}
                    className="text-sm"
                  >
                    Remove
                  </Button>
                </li>
              ))}
              {holidays.length === 0 ? <li className="text-ink-3">No closed dates set.</li> : null}
            </ul>
          </>
        ) : loadError ? null : (
          <p className="text-sm text-ink-2">Loading...</p>
        )}
        {saveError ? (
          <p role="alert" className={`text-sm ${errorBoxClass}`}>
            {saveError}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={busy || !loaded} className="text-sm">
            Save operating days
          </Button>
          {saved ? (
            <span role="status" className="text-sm text-success">
              Operating days saved
            </span>
          ) : null}
        </div>
      </Section>
    </form>
  );
}
