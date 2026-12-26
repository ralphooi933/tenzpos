import { formatDateDMY } from '../../domain';
import { STOCKTAKE_STATUS_LABELS, stocktakeLabel, type StocktakeStatus } from '../../domain/transfers';
import type { SoldBy } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadExcelJs, neutraliseFormula, safeCell } from './exportData';

/*
 * Stock-takes in the back office. The sheet header is a plain table select; everything about the lines goes through
 * bo_stocktake_get, which leaves out the expected quantities of a blind count that is still being counted.
 *
 * The method: when a count is saved the server notes the outlet's stock at that moment (the expected quantity). The variance is
 * the count less that figure, so a sale rung up after a line was counted stays a sale. Posting writes one adjustment per counted
 * line with a variance; lines nobody counted are listed and left alone.
 */

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => Number(v ?? 0);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const REASONS: Record<string, string> = {
  'confirm the variance': 'Confirm the variance to post the stock-take',
  'review the stock-take': 'Review the stock-take again before posting',
  'nothing has been counted': 'Count at least one item before posting',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

export interface Stocktake {
  id: string;
  takeNo: number;
  label: string;
  outletId: string;
  scopeLabel: string;
  blind: boolean;
  remark: string;
  status: StocktakeStatus;
  version: number;
  createdByLabel: string;
  createdAt: string;
  postedAt: string | null;
  postedCounted: number;
  postedUncounted: number;
  postedAdjusted: number;
  postedVarianceSen: number;
}

const asTake = (r: Row): Stocktake => {
  const c = toCamel(r);
  return {
    id: text(c.id), takeNo: num(c.takeNo), label: stocktakeLabel(num(c.takeNo)), outletId: text(c.outletId), scopeLabel: text(c.scopeLabel), blind: c.blind === true,
    remark: text(c.remark), status: text(c.status) as StocktakeStatus, version: num(c.version), createdByLabel: text(c.createdByLabel), createdAt: text(c.createdAt),
    postedAt: typeof c.postedAt === 'string' ? c.postedAt : null, postedCounted: num(c.postedCounted), postedUncounted: num(c.postedUncounted),
    postedAdjusted: num(c.postedAdjusted), postedVarianceSen: num(c.postedVarianceSen),
  };
};

export async function listStocktakes(deps: BoDeps, status: StocktakeStatus | '' = ''): Promise<Stocktake[]> {
  const rows = await selectAll(deps.gw, 'stock_takes', {
    filters: status ? [{ col: 'status', op: 'eq', value: status }] : [],
    order: [{ col: 'take_no', desc: true }],
  });
  return rows.map(asTake);
}

export interface StocktakeLine {
  id: string;
  lineNo: number;
  variantId: string;
  description: string;
  category: string;
  soldBy: SoldBy;
  unitCostSen: number;
  countedQty: number | null;
  /** Null for a blind count that is still being counted. */
  expectedQty: number | null;
  varianceQty: number | null;
  varianceSen: number | null;
  countedBy: string;
  note: string;
}

export interface StocktakeSummary {
  lines: number;
  counted: number;
  uncounted: number;
  matching: number | null;
  over: number | null;
  under: number | null;
  gainSen: number | null;
  lossSen: number | null;
  varianceSen: number | null;
}

export interface StocktakeDetail {
  id: string;
  label: string;
  status: StocktakeStatus;
  version: number;
  outletId: string;
  outletName: string;
  scopeLabel: string;
  blind: boolean;
  /** The expected quantities are hidden (a blind count still being counted). */
  hidden: boolean;
  remark: string;
  createdByLabel: string;
  createdAt: string;
  postedAt: string | null;
  postedByLabel: string;
  summary: StocktakeSummary;
  lines: StocktakeLine[];
}

/** One stock-take with its lines. `reveal` asks for the review figures of a blind count (when the person is about to post it). */
export async function loadStocktake(deps: BoDeps, id: string, reveal = false): Promise<StocktakeDetail> {
  const d = toCamel(await readable(() => deps.gw.rpc<Row>('bo_stocktake_get', { p: { id, reveal } })));
  const s = toCamel((d.summary ?? {}) as Row);
  const lines = ((d.lines ?? []) as Row[]).map((r) => {
    const c = toCamel(r);
    return {
      id: text(c.id), lineNo: num(c.lineNo), variantId: text(c.variantId), description: text(c.description), category: text(c.category),
      soldBy: (text(c.soldBy) || 'unit') as SoldBy, unitCostSen: num(c.unitCostSen), countedQty: numOrNull(c.countedQty), expectedQty: numOrNull(c.expectedQty),
      varianceQty: numOrNull(c.varianceQty), varianceSen: numOrNull(c.varianceSen), countedBy: text(c.countedBy), note: text(c.note),
    };
  });
  return {
    id: text(d.id), label: stocktakeLabel(num(d.takeNo)), status: text(d.status) as StocktakeStatus, version: num(d.version), outletId: text(d.outletId),
    outletName: text(d.outletName), scopeLabel: text(d.scopeLabel), blind: d.blind === true, hidden: d.hidden === true, remark: text(d.remark),
    createdByLabel: text(d.createdByLabel), createdAt: text(d.createdAt), postedAt: typeof d.postedAt === 'string' ? d.postedAt : null, postedByLabel: text(d.postedByLabel),
    summary: {
      lines: num(s.lines), counted: num(s.counted), uncounted: num(s.uncounted), matching: numOrNull(s.matching), over: numOrNull(s.over), under: numOrNull(s.under),
      gainSen: numOrNull(s.gainSen), lossSen: numOrNull(s.lossSen), varianceSen: numOrNull(s.varianceSen),
    },
    lines,
  };
}

export interface NewStocktake {
  /** Makes creating safe to retry. */
  requestId?: string;
  outletId?: string;
  /** Leave empty for every item. */
  categoryIds?: string[];
  blind?: boolean;
  remark?: string;
}

export async function createStocktake(deps: BoDeps, s: NewStocktake): Promise<{ id: string; label: string }> {
  const r = await readable(() =>
    deps.gw.rpc<{ id: string; takeNo: number }>('bo_stocktake_save', {
      p: {
        request_id: s.requestId ?? deps.newId(), ...(s.outletId ? { outlet_id: s.outletId } : {}), category_ids: s.categoryIds ?? [], blind: s.blind === true,
        remark: (s.remark ?? '').trim(),
      },
    }));
  return { id: r.id, label: stocktakeLabel(r.takeNo) };
}

export interface CountInput {
  lineId: string;
  /** Null takes a count back (the line is uncounted again). */
  countedQty: number | null;
  note?: string;
}

/** Saves counts part-way; the server notes the outlet's stock at this moment for each changed line. */
export async function saveCounts(deps: BoDeps, id: string, counts: CountInput[]): Promise<{ version: number; changed: number }> {
  if (counts.length === 0) return { version: 0, changed: 0 };
  return readable(() =>
    deps.gw.rpc<{ version: number; changed: number }>('bo_stocktake_count', {
      p: { id, lines: counts.map((c) => ({ line_id: c.lineId, counted_qty: c.countedQty, ...(c.note === undefined ? {} : { note: c.note }) })) },
    }));
}

export interface PostResult {
  status: 'ok' | 'duplicate';
  counted: number;
  adjusted: number;
  varianceSen: number;
  gainSen: number;
  lossSen: number;
  uncounted: Array<{ lineId: string; description: string }>;
}

/** Posts the stock-take: the person has confirmed the variance they reviewed (`baseVersion`). Safe to retry with the same request id. */
export async function postStocktake(deps: BoDeps, id: string, baseVersion: number, requestId: string): Promise<PostResult> {
  return readable(() => deps.gw.rpc<PostResult>('bo_stocktake_post', { p: { id, request_id: requestId, confirm: true, base_version: baseVersion } }));
}

export async function cancelStocktake(deps: BoDeps, id: string, reason = ''): Promise<void> {
  await readable(() => deps.gw.rpc('bo_stocktake_cancel', { p: { id, reason: reason.trim() } }));
}

// ---------------------------------------------------------------- Excel

const rm = (sen: number): number => sen / 100;
const day = (iso: string | null): string => (iso ? formatDateDMY(iso.slice(0, 10)) : '');

export const stocktakeExportFileName = (label: string): string => `${label.toLowerCase()}.xlsx`;

/**
 * A workbook of one stock-take: a count sheet to fill in (no expected quantities while a blind count is open) with the variance
 * columns when they are known. Every text cell is made formula-safe.
 */
export async function buildStocktakeWorkbook(d: StocktakeDetail): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const ws = wb.addWorksheet(d.label);
  const showExpected = !d.hidden;
  const cols: Array<{ key: string; header: string; money?: boolean }> = [
    { key: 'item', header: 'Item' }, { key: 'category', header: 'Category' }, { key: 'soldBy', header: 'Sold by' },
    ...(showExpected ? [{ key: 'expected', header: 'Expected (pieces or g)' }] : []),
    { key: 'counted', header: 'Counted (pieces or g)' },
    ...(showExpected ? [{ key: 'variance', header: 'Variance (pieces or g)' }, { key: 'varianceRm', header: 'Variance at cost (RM)', money: true }] : []),
    { key: 'by', header: 'Counted by' }, { key: 'note', header: 'Note' },
  ];
  ws.columns = cols.map((c) => ({ header: neutraliseFormula(c.header), key: c.key, width: Math.max(12, c.header.length + 2), style: c.money ? { numFmt: '0.00' } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const l of d.lines) {
    const row: Record<string, unknown> = {
      item: l.description, category: l.category, soldBy: l.soldBy, expected: l.expectedQty ?? '', counted: l.countedQty ?? '', variance: l.varianceQty ?? '',
      varianceRm: l.varianceSen === null ? '' : rm(l.varianceSen), by: l.countedBy, note: l.note,
    };
    ws.addRow(Object.fromEntries(cols.map((c) => [c.key, safeCell(row[c.key])])));
  }
  const info = wb.addWorksheet('Details');
  info.addRows([
    ['Stock-take', d.label], ['Outlet', d.outletName], ['Scope', d.scopeLabel], ['Status', STOCKTAKE_STATUS_LABELS[d.status]],
    ['Created', day(d.createdAt)], ['Posted', day(d.postedAt)], ['Remark', d.remark],
  ].map((r) => r.map((v) => safeCell(v))));
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

export interface CategoryChoice {
  id: string;
  name: string;
}

/** The shop's categories, for choosing what a count sheet covers. */
export async function loadCategoryChoices(deps: BoDeps): Promise<CategoryChoice[]> {
  const rows = await selectAll(deps.gw, 'categories', { order: [{ col: 'name' }, { col: 'id' }] });
  return rows.map((r) => ({ id: text(r.id), name: text(r.name) }));
}
