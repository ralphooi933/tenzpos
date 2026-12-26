import { EscposBuilder, toPrinterAscii, type CutMode } from './escpos';
import { wrapWords, type RasterImage } from './receipt';
import { ORDER_TYPE_LABELS } from './serviceCharge';
import { formatDateTimeDMY } from './time';
import type { OrderType } from './types';

/*
 * The kitchen: which station a line goes to, and what a ticket prints. The server has its own copy of the routing rule
 * (supabase/migrations/20261224000000_kitchen.sql, app.kitchen_station). No ticket ever carries a price.
 */

export interface KitchenStationRef {
  id: string;
  name: string;
  /** The counter tablet whose printer takes this station's tickets; null = display only. */
  printerDeviceId: string | null;
}

/** An outlet's switched-on stations and its routing. */
export interface KitchenConfig {
  stations: KitchenStationRef[];
  /** category id -> station id */
  categoryRoutes: Record<string, string>;
  /** item id -> station id, or null: never to the kitchen. An item with an entry ignores its category's. */
  itemRoutes: Record<string, string | null>;
}

/** The station a line of this item goes to, or null when it does not go to the kitchen. */
export function kitchenStationFor(cfg: KitchenConfig, itemId: string, categoryId: string): KitchenStationRef | null {
  const id = Object.prototype.hasOwnProperty.call(cfg.itemRoutes, itemId) ? cfg.itemRoutes[itemId] : cfg.categoryRoutes[categoryId];
  return cfg.stations.find((s) => s.id === id) ?? null;
}

/** Each line in exactly one group, its station's; lines that go nowhere are left out. Order is kept. */
export function groupByStation<T extends { itemId: string; categoryId: string; stationId?: string | null }>(
  cfg: KitchenConfig,
  lines: readonly T[],
): Array<{ station: KitchenStationRef; lines: T[] }> {
  const groups = new Map<string, { station: KitchenStationRef; lines: T[] }>();
  for (const line of lines) {
    // A line already sent keeps its station (null: it went nowhere), whatever the routing says now.
    const station = line.stationId === undefined
      ? kitchenStationFor(cfg, line.itemId, line.categoryId)
      : cfg.stations.find((s) => s.id === line.stationId);
    if (!station) continue;
    const g = groups.get(station.id) ?? { station, lines: [] };
    g.lines.push(line);
    groups.set(station.id, g);
  }
  return [...groups.values()];
}

/**
 * Free text made safe for paper and screen: tabs and line breaks become spaces and every other control byte is removed, so a
 * remark can never send the printer a command (cut, drawer kick, and so on).
 */
export function cleanKitchenText(s: string): string {
  return s
    .replace(/[\t\r\n\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
}

export interface KitchenSlipLine {
  name: string;
  qty: number;
  addons: string[];
  note: string;
}

export interface KitchenSlip {
  kind: 'new' | 'void' | 'moved';
  number: string;
  stationName: string;
  tableName: string | null;
  fromTableName: string | null;
  queueNo: string | null;
  orderType: OrderType;
  staffName: string;
  sentAt: string;
  lines: KitchenSlipLine[];
}

export interface KitchenRow {
  text: string;
  bold?: boolean;
  /** Printed double width and height. */
  big?: boolean;
  /** Set when the row holds text the printer cannot show and was drawn as a picture. */
  raster?: RasterImage;
}

/** "Table 5", "Table 2 > Table 5" or "Queue A-012". */
export function kitchenWhere(s: Pick<KitchenSlip, 'tableName' | 'fromTableName' | 'queueNo' | 'kind'>): string {
  if (s.kind === 'moved' && s.tableName) return `Table ${s.fromTableName ?? '?'} > Table ${s.tableName}`;
  if (s.tableName) return `Table ${s.tableName}`;
  return s.queueNo ? `Queue ${s.queueNo}` : '';
}

/** The ticket as printable rows: every text is stripped of control bytes and made ASCII before layout. */
export function formatKitchenRows(s: KitchenSlip, width: 32 | 48, o: { reprint?: boolean; note?: string | undefined; encode?: (s: string) => string } = {}): KitchenRow[] {
  const safe = (t: string): string => (o.encode ?? toPrinterAscii)(cleanKitchenText(t));
  const out: KitchenRow[] = [];
  const add = (text: string, size: number, style: Omit<KitchenRow, 'text'> = {}, indent = '') => {
    for (const part of wrapWords(safe(text), size - indent.length)) out.push({ text: indent + part, ...style });
  };
  const big = (t: string) => add(t, width / 2, { big: true, bold: true });
  if (o.reprint) big('REPRINT');
  if (s.kind === 'void') big('** VOID **');
  if (s.kind === 'moved') big('** MOVED **');
  big(kitchenWhere(s));
  add(s.stationName, width, { bold: true });
  add(`${ORDER_TYPE_LABELS[s.orderType]}  #${s.number}`, width);
  add(formatDateTimeDMY(s.sentAt), width);
  if (s.staffName) add(`Staff: ${s.staffName}`, width);
  if (o.note) add(o.note, width, { bold: true });
  out.push({ text: '-'.repeat(width) });
  for (const l of s.lines) {
    add(`${s.kind === 'void' ? 'VOID ' : ''}${l.qty}x ${l.name}`, width, { bold: true });
    for (const a of l.addons) add(`+ ${a}`, width, {}, '  ');
    if (cleanKitchenText(l.note)) add(`* ${l.note}`, width, { bold: true }, '  ');
  }
  return out;
}

export function encodeKitchenTicket(rows: readonly KitchenRow[], o: { width: 32 | 48; cut: CutMode }): Uint8Array {
  const b = new EscposBuilder().init();
  for (const r of rows) {
    if (r.raster) b.raster(r.raster);
    else b.size(r.big ? 2 : 1, r.big ? 2 : 1).bold(r.bold === true).text(r.text);
  }
  return b.size(1, 1).bold(false).feed(4).cut(o.cut).build();
}
