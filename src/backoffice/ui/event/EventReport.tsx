import { useEffect, useState } from 'react';
import { formatDateDMY, formatRM } from '../../../domain';
import type { EventRecord } from '../../../domain/events';
import { Button, errorBoxClass } from '../../../ui';
import { addDays } from '../../services/dashboardPeriod';
import {
  cashDifference,
  eventCsv,
  eventFileName,
  eventRange,
  eventSummaryHtml,
  hourLabel,
  itemLabel,
  loadEventReport,
  type EventReportData,
} from '../../services/eventReport';
import { todayMyt } from '../../format';
import { eventMessage, listEvents } from '../../services/events';
import { useBoDeps } from '../BoDepsContext';
import { inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { downloadBlob, type Download } from '../download';
import { isNative } from '../../../counter/native/platform';
import { printSystemPage } from '../../../counter/native/systemPrint';
import { printInBrowser } from '../../../counter/native/webPrint';
import { shareBlob } from '../../../shared/download';

const daysOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 62; d = addDays(d, 1)) out.push(d);
  return out;
};

/**
 * The tablet app has no window.print() of its own for a frame, and a browser's security rules strip a frame's styles: both go
 * the way the receipts go, Android's print screen or a copy of the page inside this one.
 */
const printSummary = (data: EventReportData): Promise<void> => {
  const job = { html: eventSummaryHtml(data), name: eventFileName(data, 'pdf'), paper: 'a4' as const };
  return isNative() ? printSystemPage(job) : printInBrowser(job);
};

export function EventReport({ download = downloadBlob }: { download?: Download }) {
  const deps = useBoDeps();
  const [events, setEvents] = useState<EventRecord[] | null>(null);
  const [id, setId] = useState('');
  const [day, setDay] = useState('');
  const [data, setData] = useState<EventReportData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listEvents(deps)
      .then((list) => {
        setEvents(list);
        setId(list[0]?.id ?? '');
      })
      .catch((e: unknown) => setError(eventMessage(e)));
  }, [deps]);

  const event = events?.find((e) => e.id === id) ?? null;
  useEffect(() => {
    if (!event) return;
    let stale = false;
    setData(null);
    setError(null);
    loadEventReport(deps, event, todayMyt(deps), day || null)
      .then((d) => !stale && setData(d))
      .catch((e: unknown) => !stale && setError(eventMessage(e)));
    return () => {
      stale = true;
    };
  }, [deps, event, day]);

  if (events !== null && events.length === 0) {
    return <p className="text-ink-2">No events yet. Start one on the My event screen or on the tablet.</p>;
  }
  const range = event ? eventRange(event, todayMyt(deps)) : null;
  const summary = () => new Blob([eventSummaryHtml(data!)], { type: 'text/html' });

  const sent = (work: Promise<void>) => void work.catch((e: unknown) => setError(eventMessage(e)));
  // In the app the file goes to the share sheet: an event report is made to be sent to someone.
  const save = (name: string, blob: Blob) => void (isNative() ? shareBlob(name, blob) : download(name, blob));

  async function share() {
    if (isNative()) return save(eventFileName(data!, 'html'), summary());
    const file = new File([summary()], eventFileName(data!, 'html'), { type: 'text/html' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: data!.event.name }).catch(() => undefined);
    } else {
      download(file.name, file);
    }
  }

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <h1 className="text-2xl font-bold text-ink">Event report</h1>
      <div className="flex flex-wrap gap-3">
        <select aria-label="Event" className={`${inputClass} min-h-12`} value={id} onChange={(e) => (setId(e.target.value), setDay(''))}>
          {events?.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name} ({formatDateDMY(e.startsOn)})
            </option>
          ))}
        </select>
        <select aria-label="Day" className={`${inputClass} min-h-12`} value={day} onChange={(e) => setDay(e.target.value)}>
          <option value="">The whole event</option>
          {range && daysOf(range.from, range.to).map((d, i) => (
            <option key={d} value={d}>
              Day {i + 1}: {formatDateDMY(d)}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="alert" className={errorBoxClass}>{error}</p>}
      {!data && !error && <p className="text-ink-2">Loading...</p>}
      {data && (
        <>
          <Panel title={day ? 'This day' : 'The whole event'}>
            <p data-testid="event-taken" className="text-5xl font-bold tabular-nums text-ink">{formatRM(data.takenSen)}</p>
            <p className="text-ink-2">taken after refunds, from <span data-testid="event-bills">{data.bills}</span> bills</p>
            <p className="text-sm text-ink-3">A day runs from opening the cash box: what you sell after midnight counts on the day you opened it.</p>
            <div className="mt-3 flex flex-wrap gap-3">
              <Button variant="primary" size="lg" onClick={() => void share()}>Share summary</Button>
              <Button size="lg" onClick={() => sent(printSummary(data))}>Print summary</Button>
              <Button size="lg" onClick={() => save(eventFileName(data, 'csv'), new Blob([eventCsv(data)], { type: 'text/csv;charset=utf-8' }))}>
                Spreadsheet
              </Button>
            </div>
          </Panel>
          <Section title="Best sellers" empty="Nothing sold yet" head={['Item', 'Sold', 'Sales before SST']} rows={data.items.map((i) => [itemLabel(i), String(i.qty), formatRM(i.netSen)])} />
          <Section title="How people paid" empty="No payments yet" head={['Paid by', 'Sales', 'Total']} rows={data.payments.map((p) => [p.method, String(p.sales), formatRM(p.netSen)])} />
          <Section
            title="Cash each day"
            empty="No day has been opened yet"
            head={['Day', 'Expected', 'Counted', 'Difference']}
            rows={data.cash.map((d) => {
              const diff = cashDifference(d);
              return [
                formatDateDMY(d.date),
                d.expectedSen === null ? (d.open ? 'Day still open' : '-') : formatRM(d.expectedSen),
                d.countedSen === null ? '-' : formatRM(d.countedSen),
                diff === null ? '-' : formatRM(diff),
              ];
            })}
          />
          <Section title="Sales by hour" empty="No sales yet" head={['Hour', 'Bills', 'Sales']} rows={data.hours.map((h) => [hourLabel(h.hour), String(h.bills), formatRM(h.netSen)])} />
        </>
      )}
    </div>
  );
}

function Section({ title, head, rows, empty }: { title: string; head: string[]; rows: string[][]; empty: string }) {
  return (
    <Panel title={title}>
      {rows.length === 0 ? (
        <p className="text-ink-2">{empty}</p>
      ) : (
        <table className="w-full text-left" aria-label={title}>
          <thead>
            <tr>{head.map((h, i) => <th key={h} className={`py-2 text-ink-3 ${i > 0 ? 'text-right' : ''}`}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, n) => (
              <tr key={n} className="border-t border-line-soft">
                {r.map((c, i) => <td key={i} className={`py-2 text-ink ${i > 0 ? 'text-right tabular-nums' : ''}`}>{c}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
