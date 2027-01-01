import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatDateDMY, formatRM } from '../../../domain';
import type { EventRecord } from '../../../domain/events';
import { Button, errorBoxClass } from '../../../ui';
import { endEvent, eventMessage, listEvents, loadQrTypes, removeQr, saveEvent, startEvent, uploadQr, type QrType } from '../../services/events';
import { todayMyt } from '../../format';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { extOf, resizeImage } from '../components/imageResize';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';

/** "My event": start, change or end the event, and add the payment QR pictures. */
export function EventScreen() {
  const deps = useBoDeps();
  const [events, setEvents] = useState<EventRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => setEvents(await listEvents(deps)), [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(eventMessage(e)));
  }, [reload]);

  const running = events?.find((e) => e.status === 'running') ?? null;
  const last = events?.find((e) => e.status === 'ended') ?? null;
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <h1 className="text-2xl font-bold text-ink">My event</h1>
      {error && <p role="alert" className={errorBoxClass}>{error}</p>}
      {events === null ? (
        !error && <p className="text-ink-2">Loading...</p>
      ) : (
        <EventForm key={running ? `${running.id}-${running.version}` : 'new'} running={running} last={last} onDone={reload} />
      )}
      <QrPictures />
    </div>
  );
}

function EventForm({ running, last, onDone }: { running: EventRecord | null; last: EventRecord | null; onDone: () => Promise<void> }) {
  const deps = useBoDeps();
  const [name, setName] = useState(running?.name ?? '');
  const [from, setFrom] = useState(running?.startsOn ?? todayMyt(deps));
  const [to, setTo] = useState(running?.endsOn ?? todayMyt(deps));
  const [floatSen, setFloatSen] = useState<number | null>(running?.floatSen ?? 10000);
  const [copy, setCopy] = useState(true);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const late = !!running && todayMyt(deps) > running.endsOn;
  const [lastDay, setLastDay] = useState(running?.endsOn ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);

  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      setMessage({ text: done, bad: false });
      await onDone();
    } catch (e) {
      setMessage({ text: eventMessage(e), bad: true });
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const input = { name, startsOn: from, endsOn: to, floatSen: floatSen ?? -1 };
    void run(
      () => (running ? saveEvent(deps, running.id, input) : startEvent(deps, input, copy && last ? last.id : undefined)),
      running ? 'Saved' : 'Your event has started',
    );
  }

  return (
    <Panel title={running ? 'The event that is on now' : 'Start a new event'}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Event name">
          <input className={`${inputClass} min-h-12`} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="flex gap-3">
          <Field label="First day">
            <input type="date" className={`${inputClass} min-h-12`} value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="Last day">
            <input type="date" className={`${inputClass} min-h-12`} value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </div>
        <Field label="Cash you start each day with (RM)">
          <MoneyInput label="Starting cash" value={floatSen} onChange={setFloatSen} />
        </Field>
        {!running && last && (
          <label className="flex min-h-12 items-center gap-3 text-ink">
            <input type="checkbox" className="h-5 w-5" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
            Start from my last event's menu ({last.name}, {formatDateDMY(last.startsOn)}): same items, prices and counts
          </label>
        )}
        {running && <p className="text-ink-2">Starting cash {formatRM(running.floatSen)}. Count your cash on the tablet each day.</p>}
        <p role="alert" className={message?.bad ? errorBoxClass : 'min-h-6 text-success'}>{message?.text}</p>
        {running && confirmEnd && late && (
          <Field label="Which was the last day of the event?">
            <input type="date" className={`${inputClass} min-h-12`} min={running.startsOn} max={todayMyt(deps)} value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
          </Field>
        )}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" variant="primary" size="lg" disabled={busy}>
            {running ? 'Save changes' : 'Start event'}
          </Button>
          {running && !confirmEnd && (
            <Button type="button" size="lg" onClick={() => setConfirmEnd(true)}>
              End the event
            </Button>
          )}
          {running && confirmEnd && (
            <Button type="button" size="lg" disabled={busy} onClick={() => void run(() => endEvent(deps, running.id, late ? lastDay : undefined), 'The event has ended')}>
              Yes, end it now
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}

function QrPictures() {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const [types, setTypes] = useState<QrType[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => setTypes(await loadQrTypes(deps)), [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(eventMessage(e)));
  }, [reload]);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      await reload();
    } catch (e) {
      setError(eventMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const pick = (type: QrType, file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      const blob = await resizeImage(file, 1200, 1200);
      await uploadQr(deps, type, blob, extOf(blob.type), shopId);
    });
  };

  return (
    <Panel title="Your payment QR">
      <div className="flex flex-col gap-4">
        <p className="text-ink-2">
          Upload the DuitNow or e-wallet QR picture from your bank app. At checkout the tablet shows it big for your customer to scan, and you tap
          "Paid" when you see the money. TenzPOS does not check that the money arrived.
        </p>
        {error && <p role="alert" className={errorBoxClass}>{error}</p>}
        {types?.map((t) => (
          <div key={t.id} className="flex flex-wrap items-center gap-4 border-t border-line-soft pt-3">
            <span className="min-w-28 flex-1 font-semibold text-ink">{t.name}</span>
            {t.qrImageUrl && <img src={t.qrImageUrl} alt={`${t.name} QR`} className="h-28 w-28 rounded-lg object-contain p-1" style={{ background: '#fff' }} />}
            <label data-guide={t === types[0] ? 'qr' : undefined} className="flex min-h-12 cursor-pointer items-center rounded-full border border-line px-4 font-semibold text-ink">
              {t.qrImageUrl ? 'Change picture' : 'Add picture'}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label={`QR picture for ${t.name}`}
                disabled={busy}
                onChange={(e) => pick(t, e.target.files?.[0])}
              />
            </label>
            {t.qrImageUrl && (
              <Button type="button" disabled={busy} onClick={() => void run(() => removeQr(deps, t))}>
                Remove
              </Button>
            )}
          </div>
        ))}
      </div>
    </Panel>
  );
}

