import type { PromiseExtended } from 'dexie';
import { cleanKitchenText, groupByStation, type KitchenConfig, type KitchenSlip, type KitchenSlipLine, type OrderType } from '../../domain';
import type { SyncTransport } from '../sync/transport';
import { loadPrinterConfig, parsePrinterConfig } from '../printing/config';
import type { PrinterConfig } from '../printing/types';
import type { Deps } from './deps';

/*
 * The counter's side of the kitchen (server: supabase/migrations/20261224000000_kitchen.sql). Everything is kept in the meta
 * store: the outlet's stations and routes, and one print entry per ticket this tablet prints. The tablet that sends a round or
 * takes a sale makes the tickets, prints them and pushes them with the action, so it works offline. A ticket it cannot print
 * (no printer here, the station's printer is another tablet) waits on the server for that tablet; so do tickets the server
 * made itself (a table move, a QR order).
 */

const CONFIG_KEY = 'kitchen';
const PRINTERS_KEY = 'kitchenPrinters';
const PREFIX = 'kp:';
/** Printed entries are dropped after this long (a failed one stays until someone deals with it). */
const KEEP_MS = 24 * 3600_000;

export interface KitchenPrintEntry {
  id: string;
  stationId: string;
  slip: KitchenSlip;
  status: 'pending' | 'printed' | 'failed';
  error?: string;
  reprint: boolean;
  /** A line on the paper saying the station's printer is elsewhere. */
  note?: string;
  /** Came from the server: it is told once this is printed. */
  remote: boolean;
  acked?: boolean;
  at: string;
}

/** A ticket as pushed with its action (the server takes the text from its own rows). */
export interface KitchenTicket {
  id: string;
  stationId: string;
  kind: 'new' | 'void';
  number: string;
  lineIds: string[];
  voidIds: string[];
  createdAt: string;
  /** This tablet dealt with the paper; false leaves it to the station's printer tablet. */
  handled: boolean;
}

/** A printer on the network for one station, set on this tablet; without one the station uses the receipt printer. */
export type KitchenPrinters = Record<string, { host: string; port: number }>;

export function loadKitchenConfig(deps: Deps): PromiseExtended<KitchenConfig | null> {
  return deps.db.meta.get(CONFIG_KEY).then((r) => (r?.value as KitchenConfig | undefined) ?? null);
}

export function loadKitchenPrinters(deps: Deps): PromiseExtended<KitchenPrinters> {
  return deps.db.meta.get(PRINTERS_KEY).then((r) => (r?.value as KitchenPrinters | undefined) ?? {});
}

export async function saveKitchenPrinter(deps: Deps, stationId: string, at: { host: string; port: number } | null): Promise<void> {
  const all = { ...(await loadKitchenPrinters(deps)) };
  if (at === null) delete all[stationId];
  else {
    if (!parsePrinterConfig({ connection: { kind: 'lan', ...at } })) throw new Error('Enter the printer address as numbers, e.g. 192.168.1.50');
    all[stationId] = at;
  }
  await deps.db.meta.put({ key: PRINTERS_KEY, value: all });
}

/** The printer a station's ticket goes to on this tablet, or null when it has none. */
export async function kitchenPrinterFor(deps: Deps, stationId: string): Promise<PrinterConfig | null> {
  const own = (await loadKitchenPrinters(deps))[stationId];
  const receipt = await loadPrinterConfig(deps);
  if (own) return { connection: { kind: 'lan', ...own }, cut: receipt?.cut ?? 'full', kickDrawer: false };
  return receipt;
}

const entryKey = (id: string): string => PREFIX + id;
const putEntry = (deps: Deps, e: KitchenPrintEntry) => deps.db.meta.put({ key: entryKey(e.id), value: e });

export function loadPrintEntries(deps: Deps): PromiseExtended<KitchenPrintEntry[]> {
  return deps.db.meta
    .where('key')
    .startsWith(PREFIX)
    .toArray()
    .then((rows) => rows.map((r) => r.value as KitchenPrintEntry).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)));
}

/** The name a ticket shows, as the server writes it. */
export const kitchenLineName = (item: string, variant: string, weightG?: number | null): string =>
  (variant.startsWith(item) ? variant : `${item} ${variant}`) + (weightG != null ? ` ${weightG} g` : '');

export interface TicketLine {
  /** The order or sale line (for a void ticket, the void) this is. */
  refId: string;
  itemId: string;
  categoryId: string;
  name: string;
  qty: number;
  addons: string[];
  note: string;
  /** For a void: where the line was sent (see LocalOrderLine.stationId). */
  stationId?: string | null;
}

export interface TicketRequest {
  kind: 'new' | 'void';
  lines: TicketLine[];
  tableName: string | null;
  queueNo: string | null;
  orderType: OrderType;
  staffId: string;
}

/**
 * Makes the tickets of one round, sale or void and queues their printing: one per station, holding only these lines. Call it
 * inside the action's transaction (it must include db.meta, db.settings and db.staff) and push the result with the action.
 * It awaits Dexie directly and calls no other async function: see the note in sync/actions.ts.
 */
export async function planTickets(deps: Deps, req: TicketRequest): Promise<KitchenTicket[]> {
  const { db } = deps;
  const cfg = (await db.meta.get(CONFIG_KEY))?.value as KitchenConfig | undefined;
  if (!cfg || cfg.stations.length === 0) return [];
  const groups = groupByStation(cfg, req.lines);
  if (groups.length === 0) return [];
  const deviceId = (await db.settings.get('settings'))?.deviceId ?? '';
  const staffName = (await db.staff.get(req.staffId))?.name ?? '';
  const own = ((await db.meta.get(PRINTERS_KEY))?.value ?? {}) as KitchenPrinters;
  const receipt = parsePrinterConfig((await db.meta.get('printerConfig'))?.value);
  const now = deps.now().toISOString();
  // This tablet's ticket numbers, like queue numbers: they start again each business day (Malaysia time).
  const date = new Date(Date.parse(now) + 8 * 3600_000).toISOString().slice(0, 10);
  const prev = (await db.meta.get('kitchenSeq'))?.value as { date: string; seq: number } | undefined;
  let seq = prev?.date === date ? prev.seq : 0;
  const out: KitchenTicket[] = [];
  const entries: Array<{ key: string; value: KitchenPrintEntry }> = [];
  for (const { station, lines } of groups) {
    const id = deps.newId();
    const number = `${deviceId}-K${++seq}`;
    const elsewhere = station.printerDeviceId !== null && station.printerDeviceId !== deviceId;
    let handled = true;
    if (station.printerDeviceId !== null) {
      const printer = own[station.id] !== undefined || receipt !== null;
      if (!printer && elsewhere) handled = false;
      else {
        const slip: KitchenSlip = {
          kind: req.kind, number, stationName: station.name, tableName: req.tableName, fromTableName: null, queueNo: req.queueNo,
          orderType: req.orderType, staffName, sentAt: now,
          lines: lines.map((l): KitchenSlipLine => ({ name: l.name, qty: l.qty, addons: l.addons, note: cleanKitchenText(l.note) })),
        };
        entries.push({
          key: entryKey(id),
          value: {
            id, stationId: station.id, slip, status: printer ? 'pending' : 'failed', reprint: false, remote: false, at: now,
            ...(printer ? {} : { error: 'Printer not set up on this tablet.' }),
            ...(elsewhere ? { note: `Printer of ${station.name} is on ${station.printerDeviceId}. Take this there.` } : {}),
          },
        });
      }
    }
    out.push({
      id, stationId: station.id, kind: req.kind, number,
      lineIds: req.kind === 'new' ? lines.map((l) => l.refId) : [],
      voidIds: req.kind === 'void' ? lines.map((l) => l.refId) : [],
      createdAt: now, handled,
    });
  }
  await db.meta.bulkPut([{ key: 'kitchenSeq', value: { date, seq } }, ...entries]);
  return out;
}

export interface UnprintedTicket {
  id: string;
  number: string;
  stationName: string;
  printerDeviceId: string;
}

type ServerJob = Omit<KitchenSlip, 'stationName' | 'lines'> & {
  id: string;
  stationId: string;
  lines: Array<{ name: string; qty: number; addons: string[]; note: string }>;
};

/**
 * Asks the server for the outlet's stations and routes, the tickets waiting for this tablet's printer, and its own that no
 * tablet has printed. Null when the server cannot be reached; what the tablet holds then stays.
 */
export async function refreshKitchen(deps: Deps, transport: SyncTransport | null): Promise<{ unprinted: UnprintedTicket[] } | null> {
  if (!transport) return null;
  let raw: KitchenConfig & { jobs?: ServerJob[]; unprinted?: UnprintedTicket[] };
  try {
    raw = (await transport.rpc('sync_kitchen', {})) as typeof raw;
  } catch {
    return null;
  }
  if (!Array.isArray(raw?.stations)) return null;
  const cfg: KitchenConfig = { stations: raw.stations, categoryRoutes: raw.categoryRoutes ?? {}, itemRoutes: raw.itemRoutes ?? {} };
  const now = deps.now();
  const acks: string[] = [];
  await deps.db.transaction('rw', deps.db.meta, async () => {
    if (JSON.stringify(await loadKitchenConfig(deps)) !== JSON.stringify(cfg)) await deps.db.meta.put({ key: CONFIG_KEY, value: cfg });
    for (const { id, stationId, lines, ...slip } of raw.jobs ?? []) {
      const have = (await deps.db.meta.get(entryKey(id)))?.value as KitchenPrintEntry | undefined;
      if (have) {
        if (have.status === 'printed') acks.push(id);
        continue;
      }
      const stationName = cfg.stations.find((s) => s.id === stationId)?.name ?? 'Kitchen';
      await putEntry(deps, {
        id, stationId, slip: { ...slip, stationName, lines }, status: 'pending', reprint: false, remote: true, at: now.toISOString(),
      });
    }
    for (const e of await loadPrintEntries(deps)) {
      if (e.status === 'printed' && now.getTime() - Date.parse(e.at) > KEEP_MS) await deps.db.meta.delete(entryKey(e.id));
    }
  });
  for (const id of acks) await ack(deps, transport, id);
  return { unprinted: raw.unprinted ?? [] };
}

async function ack(deps: Deps, transport: SyncTransport | null, id: string): Promise<void> {
  if (!transport) return;
  try {
    await transport.rpc('kitchen_ack_print', { p: { ticket_id: id } });
  } catch {
    return; // the next refresh offers the job again and this is retried
  }
  const e = (await deps.db.meta.get(entryKey(id)))?.value as KitchenPrintEntry | undefined;
  if (e) await putEntry(deps, { ...e, acked: true });
}

/** Prints what is waiting, one at a time. A failure stays on the entry until someone presses Print again. */
export async function printPendingTickets(
  deps: Deps,
  transport: SyncTransport | null,
  print: (e: KitchenPrintEntry) => Promise<void>,
  describe: (err: unknown) => string,
): Promise<void> {
  for (;;) {
    const e = (await loadPrintEntries(deps)).find((x) => x.status === 'pending');
    if (!e) return;
    try {
      await print(e);
    } catch (err) {
      await putEntry(deps, { ...e, status: 'failed', error: describe(err) });
      continue;
    }
    const { error: _error, ...rest } = e;
    await putEntry(deps, { ...rest, status: 'printed' });
    if (e.remote) await ack(deps, transport, e.id);
  }
}

/** Print again, marked REPRINT (it may have partly come out). */
export async function printAgain(deps: Deps, id: string): Promise<void> {
  const e = (await deps.db.meta.get(entryKey(id)))?.value as KitchenPrintEntry | undefined;
  if (e) await putEntry(deps, { ...e, status: 'pending', reprint: true });
}

/** The kitchen was told by mouth: the warning goes. */
export async function dismissPrint(deps: Deps, id: string): Promise<void> {
  const e = (await deps.db.meta.get(entryKey(id)))?.value as KitchenPrintEntry | undefined;
  if (e) await putEntry(deps, { ...e, status: 'printed' });
}
