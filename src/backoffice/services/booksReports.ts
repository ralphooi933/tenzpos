import { photoRpc } from './billPhotos';
import type { BoDeps } from '../deps';
import { NOT_ALLOWED_BOOKS, sayRefusal } from './refusal';
import { drawerArgs, type FromDrawer } from './moneyBooks';

/*
 * Financial statements, equipment and other fixed assets, the year end and the SST summary (bookkeeping add-on). The server
 * works out every figure: bo_reports reads, bo_reports_write changes, bo_books_export hands out the accountant's export.
 */

export interface PlRow { id: string; code: string; name: string; type: 'income' | 'cost_of_sales' | 'expense'; key: string | null; sen: number; prevSen: number }

export interface ProfitAndLoss {
  from: string;
  to: string;
  compareFrom: string | null;
  compareTo: string | null;
  rows: PlRow[];
  incomeSen: number;
  costSen: number;
  expenseSen: number;
  profitSen: number;
  prevIncomeSen: number;
  prevCostSen: number;
  prevExpenseSen: number;
  prevProfitSen: number;
}

export interface SheetRow { id: string; code: string; name: string; type: 'asset' | 'liability' | 'equity'; key: string | null; sen: number }

export interface Sheet {
  asOf: string;
  fyStart: string;
  rows: SheetRow[];
  earlierProfitSen: number;
  thisProfitSen: number;
  assetsSen: number;
  liabilitiesSen: number;
  equitySen: number;
}

export interface CashFlow {
  from: string;
  to: string;
  profitSen: number;
  depreciationSen: number;
  disposalSen: number;
  workingSen: number;
  operatingSen: number;
  investingSen: number;
  financingSen: number;
  changeSen: number;
  openingSen: number;
  closingSen: number;
  rows: Array<{ id: string; code: string; name: string; group: 'working' | 'fixed' | 'financing'; sen: number }>;
  money: string[];
}

export interface Behind {
  totalSen: number;
  rows: Array<{ entryId: string; no: number; date: string; memo: string; source: string; account: string; debitSen: number; creditSen: number }>;
}

export interface SstRow { source: 'sale' | 'refund' | 'invoice' | 'credit_note'; rateBp: number | null; serviceCharge: boolean; valueSen: number; sstSen: number }

export interface SstSummary { from: string; to: string; rows: SstRow[]; booksSstSen: number; startDate: string; sstNo: string }

export interface Asset {
  id: string;
  name: string;
  category: 'equipment' | 'renovation' | 'vehicle';
  boughtDate: string;
  costSen: number;
  residualSen: number;
  lifeMonths: number;
  startMonth: string;
  paidFrom: 'cash' | 'petty' | 'bank' | 'own' | 'already';
  note: string;
  disposedDate: string | null;
  proceedsSen: number | null;
  cancelled: boolean;
  cancelReason: string | null;
  writtenOffSen: number;
  monthSen: number;
}

export interface Year {
  fyStart: string;
  fyEnd: string;
  closed: boolean;
  profitSen: number;
  leftSen: number;
  lateCount: number;
  lateSen: number;
}

export interface Years { rows: Year[]; isOwner: boolean; canClose: boolean }

export interface StockItem { id: string; name: string; priceSen: number; soldBy: 'unit' | 'kg' | '100g'; madeToOrder: boolean }

export interface InvoiceStock {
  lineNo: number;
  variantId: string;
  stockQty: number;
  outletId: string | null;
  name: string;
  soldBy: 'unit' | 'kg' | '100g';
  taken: boolean;
  backQty: number;
}

const call = <T,>(deps: BoDeps, fn: 'bo_reports' | 'bo_reports_write' | 'bo_books_export', p: Record<string, unknown>): Promise<T> =>
  sayRefusal(NOT_ALLOWED_BOOKS, () => deps.gw.rpc<T>(fn, { p }));


export const profitAndLoss = (deps: BoDeps, from: string, to: string, compare?: { from: string; to: string }) =>
  call<ProfitAndLoss>(deps, 'bo_reports', { op: 'pl', from, to, ...(compare ? { compare_from: compare.from, compare_to: compare.to } : {}) });
export const balanceSheet = (deps: BoDeps, asOf: string, compareAsOf?: string) =>
  call<{ now: Sheet; before: Sheet | null }>(deps, 'bo_reports', { op: 'balance', as_of: asOf, ...(compareAsOf ? { compare_as_of: compareAsOf } : {}) });
export const cashFlow = (deps: BoDeps, from: string, to: string) => call<CashFlow>(deps, 'bo_reports', { op: 'cashflow', from, to });
export const behind = (deps: BoDeps, accounts: string[], from: string, to: string, offset = 0) =>
  call<Behind>(deps, 'bo_reports', { op: 'lines', accounts, from, to, offset });
export const sstSummary = (deps: BoDeps, from: string, to: string) => call<SstSummary>(deps, 'bo_reports', { op: 'sst', from, to });

export const assetList = async (deps: BoDeps) => (await call<{ rows: Asset[] }>(deps, 'bo_reports', { op: 'assets' })).rows;
export interface NewAsset {
  requestId: string; name: string; category: Asset['category']; boughtDate: string; costSen: number; residualSen: number; lifeMonths: number;
  paidFrom: Asset['paidFrom']; note: string;
  drawer?: FromDrawer;
}
export const addAsset = (deps: BoDeps, a: NewAsset) => call<{ id: string }>(deps, 'bo_reports_write', {
  ...drawerArgs(a.drawer),
  op: 'asset_add', request_id: a.requestId, name: a.name, category: a.category, bought_date: a.boughtDate, cost_sen: a.costSen,
  residual_sen: a.residualSen, life_months: a.lifeMonths, paid_from: a.paidFrom, note: a.note,
});
export const disposeAsset = (deps: BoDeps, id: string, date: string, proceedsSen: number, to: 'cash' | 'petty' | 'bank' | 'none', cash: FromDrawer = {}) =>
  call(deps, 'bo_reports_write', { op: 'asset_dispose', id, date, proceeds_sen: proceedsSen, proceeds_to: to, ...drawerArgs(cash) });
export const undoDisposal = (deps: BoDeps, id: string, reason: string) => call(deps, 'bo_reports_write', { op: 'asset_undispose', id, reason });
export const cancelAsset = (deps: BoDeps, id: string, reason: string) => call(deps, 'bo_reports_write', { op: 'asset_cancel', id, reason });

export const financialYears = (deps: BoDeps) => call<Years>(deps, 'bo_reports', { op: 'years' });
export const closeYear = (deps: BoDeps, fyEnd: string, requestId: string) =>
  call<{ ok?: boolean; catchingUp?: boolean }>(deps, 'bo_reports_write', { op: 'year_close', fy_end: fyEnd, request_id: requestId });
export const undoYear = (deps: BoDeps, fyEnd: string, reason: string) => call(deps, 'bo_reports_write', { op: 'year_undo', fy_end: fyEnd, reason });

export const stockItems = (deps: BoDeps, q: string) =>
  call<{ outlets: Array<{ id: string; name: string }>; items: StockItem[] }>(deps, 'bo_reports', { op: 'stock_items', q });
export const invoiceStock = async (deps: BoDeps, id: string) =>
  (await call<{ rows: InvoiceStock[] }>(deps, 'bo_reports', { op: 'invoice_stock', id })).rows;

export interface ExportSummary {
  shop: { name: string; regNo: string; sstNo: string } | null;
  lines: number;
  accounts: Array<{ code: string; name: string; type: string; openingSen: number; debitSen: number; creditSen: number; closingSen: number }>;
  suppliers: Array<{ name: string; regNo: string; tin: string; owedSen: number }>;
  customers: Array<{ name: string; regNo: string; tin: string; owedSen: number; advanceSen: number }>;
  photos: Array<{ id: string; date: string | null; supplier: string; number: string; page: number; mime: string; size: number }>;
}

/** [entry number, date, day it happened, source, memo, account code, account name, debit sen, credit sen, by] */
export type JournalLine = [number, string, string, string, string, string, string, number, number, string];

export const exportSummary = (deps: BoDeps, from: string, to: string) => call<ExportSummary>(deps, 'bo_books_export', { op: 'summary', from, to });
export const exportJournal = (deps: BoDeps, from: string, to: string, after: number) =>
  call<{ rows: JournalLine[]; next: number | null; more: boolean }>(deps, 'bo_books_export', { op: 'journal', from, to, after });
export const exportPhotos = async (deps: BoDeps, ids: string[]) =>
  (await sayRefusal(NOT_ALLOWED_BOOKS, () => photoRpc<{ rows: Array<{ id: string; mime: string; data: string }> }>(deps, 'bo_books_export', { op: 'photos', ids }))).rows;
