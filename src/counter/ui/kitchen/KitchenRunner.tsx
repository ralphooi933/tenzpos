import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { kitchenWhere } from '../../../domain';
import { Button } from '../../../ui';
import {
  dismissPrint, kitchenPrinterFor, loadKitchenConfig, loadPrintEntries, printAgain, printPendingTickets, refreshKitchen,
  type KitchenPrintEntry, type UnprintedTicket,
} from '../../services/kitchen';
import { PrinterError } from '../../printing/types';
import { useDeps } from '../DepsContext';
import { printErrorMessage, usePrint } from '../PrintContext';
import { useSync } from '../SyncContext';

const POLL_MS = 5_000;
/** A shop without stations is only asked now and then whether it has any. */
const IDLE_POLL_MS = 60_000;
/** A ticket for another tablet's printer that has not left this tablet after this long is called out. */
const UNSENT_MS = 20_000;

/**
 * Prints this tablet's kitchen tickets, fetches the ones waiting on the server, and keeps a loud warning up for any that did
 * not come out. Mounted above every counter screen, the lock screen too.
 */
export function KitchenRunner() {
  const deps = useDeps();
  const print = usePrint();
  const { transport } = useSync();
  const config = useLiveQuery(() => loadKitchenConfig(deps), [deps]);
  const entries = useLiveQuery(() => loadPrintEntries(deps), [deps]);
  const outbox = useLiveQuery(() => deps.db.outbox.toArray(), [deps]);
  const [unprinted, setUnprinted] = useState<UnprintedTicket[]>([]);
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [, setTick] = useState(0);
  const printing = useRef(false);
  const [again, setAgain] = useState(0);
  const hasStations = (config?.stations.length ?? 0) > 0;

  const refresh = useCallback(async () => {
    const r = await refreshKitchen(deps, transport);
    if (r) setUnprinted(r.unprinted);
  }, [deps, transport]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(
      () => {
        setTick((n) => n + 1);
        void refresh();
      },
      hasStations ? POLL_MS : IDLE_POLL_MS,
    );
    return () => clearInterval(timer);
  }, [refresh, hasStations]);

  const waiting = entries?.some((e) => e.status === 'pending') === true;
  useEffect(() => {
    if (!waiting || printing.current) return;
    printing.current = true;
    const one = async (e: KitchenPrintEntry) => {
      const printer = await kitchenPrinterFor(deps, e.stationId);
      if (!printer) throw new PrinterError('not_configured');
      await print.printKitchen(e.slip, { printer, reprint: e.reprint, note: e.note });
    };
    void printPendingTickets(deps, transport, one, printErrorMessage)
      .catch(() => undefined)
      .finally(() => {
        printing.current = false;
        setAgain((n) => n + 1); // one may have arrived while the last was printing
      });
  }, [waiting, again, deps, transport, print]);

  const failed = entries?.filter((e) => e.status === 'failed') ?? [];
  const stationName = (id: string) => config?.stations.find((s) => s.id === id)?.name ?? 'the kitchen';
  const unsent = (outbox ?? []).flatMap((row) => {
    const p = row.payload;
    if ((p.kind !== 'order' && p.kind !== 'sale') || deps.now().getTime() - Date.parse(row.createdAt) < UNSENT_MS) return [];
    return (p.tickets ?? []).filter((t) => !t.handled && !hidden.includes(t.id));
  });
  const late = unprinted.filter((u) => !hidden.includes(u.id));
  if (failed.length === 0 && unsent.length === 0 && late.length === 0) return null;

  const row = 'flex flex-wrap items-center justify-between gap-3';
  const hide = (id: string) => setHidden((h) => [...h, id]);
  return (
    <div role="alert" className="fixed inset-x-0 top-0 z-50 max-h-[60vh] space-y-3 overflow-y-auto border-b-4 border-danger bg-raised p-4 text-ink shadow-lg">
      {failed.map((e) => (
        <div key={e.id} className={row}>
          <p className="text-xl font-bold text-danger">
            Kitchen ticket not printed: {stationName(e.stationId)}, {kitchenWhere(e.slip)}, #{e.slip.number}
            <span className="block text-base font-semibold text-ink-2">{e.error}</span>
          </p>
          <span className="flex gap-2">
            <Button variant="danger" className="min-h-12 text-lg font-bold" onClick={() => void printAgain(deps, e.id)}>
              Print again
            </Button>
            <Button className="min-h-12 text-base font-semibold" onClick={() => void dismissPrint(deps, e.id)}>
              I told the kitchen
            </Button>
          </span>
        </div>
      ))}
      {unsent.map((t) => (
        <div key={t.id} className={row}>
          <p className="text-xl font-bold text-danger">
            Ticket #{t.number} has not reached {stationName(t.stationId)}: no connection. Tell the kitchen.
          </p>
          <Button className="min-h-12 text-base font-semibold" onClick={() => hide(t.id)}>
            I told the kitchen
          </Button>
        </div>
      ))}
      {late.map((u) => (
        <div key={u.id} className={row}>
          <p className="text-xl font-bold text-danger">
            {u.stationName} ticket #{u.number} is not printed yet. Check tablet {u.printerDeviceId}.
          </p>
          <Button className="min-h-12 text-base font-semibold" onClick={() => hide(u.id)}>
            I told the kitchen
          </Button>
        </div>
      ))}
    </div>
  );
}
