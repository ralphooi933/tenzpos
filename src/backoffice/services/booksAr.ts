import type { BoDeps } from '../deps';
import { NOT_ALLOWED, sayRefusal } from './refusal';
import { drawerArgs, type FromDrawer } from './moneyBooks';

/*
 * Customers who buy now and pay later (bookkeeping add-on). The server does all the work and all the checking: bo_ar reads,
 * bo_ar_write changes. Every write that creates something carries a request id, so pressing twice records once.
 */

export interface Aging { current: number; d30: number; d60: number; d90: number; over90: number }

export const AGING_LABELS: Array<[keyof Aging, string]> = [
  ['current', 'Not due yet'], ['d30', '1 to 30 days late'], ['d60', '31 to 60 days late'], ['d90', '61 to 90 days late'],
  ['over90', 'Over 90 days late'],
];

export interface Customer {
  id: string;
  name: string;
  regNo: string;
  tin: string;
  address: string;
  contactName: string;
  phone: string;
  email: string;
  note: string;
  termsDays: number;
  creditLimitSen: number | null;
  active: boolean;
  memberId: string | null;
  erased: boolean;
  version: number;
}

export interface Overview {
  available: boolean;
  today: string;
  isOwner: boolean;
  sstRateBp: number;
  canLinkMembers: boolean;
  aging: Aging;
  customers: Array<Customer & { owedSen: number; overdueSen: number; advanceSen: number }>;
}

export type InvoiceStatus = 'draft' | 'issued' | 'cancelled';

export interface InvoiceRow {
  id: string;
  number: string | null;
  status: InvoiceStatus;
  issueDate: string | null;
  dueDate: string | null;
  totalSen: number;
  settledSen: number;
  owedSen: number;
  version: number;
  reference: string;
}

export interface Line { description: string; qtyMilli: number; unitPriceSen: number; amountSen: number; taxed: boolean; sstSen: number }

export interface Party { name: string; regNo: string; sstNo?: string; tin?: string; address: string; phone?: string }

export interface Invoice extends InvoiceRow {
  customerId: string;
  customerName: string;
  termsDays: number;
  note: string;
  sstRateBp: number;
  subtotalSen: number;
  sstSen: number;
  seller: Party;
  buyer: Party;
  lines: Line[];
  payments: Array<{ id: string; receipt: string; date: string; sen: number; undone: string | null }>;
  creditNotes: Array<{ id: string; number: string; date: string; totalSen: number; sstSen: number; reason: string }>;
  writeOffs: Array<{ id: string; date: string; sen: number; reason: string; undone: string | null }>;
}

export const METHODS = [
  ['cash', 'Cash'], ['bank_transfer', 'Bank transfer or DuitNow to bank'], ['cheque', 'Cheque'], ['card', 'Card'], ['ewallet', 'E-wallet'],
] as const;
export type Method = (typeof METHODS)[number][0];
export const methodLabel = (m: string): string => METHODS.find(([k]) => k === m)?.[1] ?? m;

export interface Receipt {
  id: string;
  number: string;
  date: string;
  method: Method;
  reference: string;
  amountSen: number;
  unusedSen: number;
  /** Cash that went through the drawer: cancelling it asks whether it was handed back. */
  askBack: boolean;
  /** Cancelled as "I gave the money back". */
  handedBack: boolean;
  cancelled: string | null;
  cancelReason: string | null;
  used: Array<{ id: string; invoiceId: string; invoice: string; sen: number }>;
}

export interface CustomerDetail {
  customer: Customer;
  memberName: string | null;
  owedSen: number;
  advanceSen: number;
  aging: Aging;
  invoices: InvoiceRow[];
  receipts: Receipt[];
}

export interface Statement {
  from: string;
  to: string;
  openingSen: number;
  closingSen: number;
  advanceSen: number;
  aging: Aging;
  customer: Customer;
  shop: Party | null;
  rows: Array<{ date: string; what: string; ref: string; chargeSen: number; creditSen: number; balanceSen: number }>;
}

const call = <T,>(deps: BoDeps, fn: 'bo_ar' | 'bo_ar_write', p: Record<string, unknown>): Promise<T> =>
  sayRefusal(NOT_ALLOWED, () => deps.gw.rpc<T>(fn, { p }));

export const arOverview = (deps: BoDeps) => call<Overview>(deps, 'bo_ar', { op: 'overview' });
export const arCustomer = (deps: BoDeps, id: string) => call<CustomerDetail>(deps, 'bo_ar', { op: 'customer', id });
export const arInvoice = (deps: BoDeps, id: string) => call<Invoice>(deps, 'bo_ar', { op: 'invoice', id });
export const arStatement = (deps: BoDeps, id: string, from: string, to: string) => call<Statement>(deps, 'bo_ar', { op: 'statement', id, from, to });
export const arMembers = async (deps: BoDeps, q: string) =>
  (await call<{ rows: Array<{ id: string; name: string; phone: string }> }>(deps, 'bo_ar', { op: 'members', q })).rows;

export interface CustomerInput {
  id?: string;
  version?: number;
  requestId: string;
  name: string;
  regNo: string;
  tin: string;
  address: string;
  contactName: string;
  phone: string;
  email: string;
  note: string;
  termsDays: number;
  creditLimitSen: number | null;
  active: boolean;
  memberId: string | null;
}

export const saveCustomer = (deps: BoDeps, c: CustomerInput) =>
  call<{ id: string }>(deps, 'bo_ar_write', {
    op: 'customer_save', ...(c.id ? { id: c.id, version: c.version } : {}), request_id: c.requestId, name: c.name, reg_no: c.regNo,
    tin: c.tin, address: c.address, contact_name: c.contactName, phone: c.phone, email: c.email, note: c.note, terms_days: c.termsDays,
    credit_limit_sen: c.creditLimitSen, active: c.active, member_id: c.memberId,
  });
export const eraseCustomer = (deps: BoDeps, id: string) => call(deps, 'bo_ar_write', { op: 'customer_erase', id });

export interface LineInput { description: string; qtyMilli: number; unitPriceSen: number; taxed: boolean; variantId?: string }
export interface InvoiceInput {
  id?: string;
  version?: number;
  requestId: string;
  customerId: string;
  termsDays: number;
  reference: string;
  note: string;
  lines: LineInput[];
  /** Where goods taken from stock leave from, when there is more than one outlet. */
  outletId?: string;
}

export const saveInvoice = (deps: BoDeps, i: InvoiceInput) =>
  call<{ id: string }>(deps, 'bo_ar_write', {
    op: 'invoice_save', ...(i.id ? { id: i.id, version: i.version } : {}), request_id: i.requestId, customer_id: i.customerId,
    terms_days: i.termsDays, reference: i.reference, note: i.note,
    lines: i.lines.map((l) => ({ description: l.description, qty_milli: l.qtyMilli, unit_price_sen: l.unitPriceSen, taxed: l.taxed, ...(l.variantId ? { variant_id: l.variantId } : {}) })),
    ...(i.outletId ? { outlet_id: i.outletId } : {}),
  });
export const deleteDraft = (deps: BoDeps, id: string) => call(deps, 'bo_ar_write', { op: 'invoice_delete', id });
export const issueInvoice = (deps: BoDeps, id: string, version: number, date: string, overLimit = false, stock: { allowShort?: boolean; outletId?: string } = {}) =>
  call<Invoice>(deps, 'bo_ar_write', {
    op: 'invoice_issue', id, version, date, over_limit: overLimit, ...(stock.allowShort ? { allow_short: true } : {}),
    ...(stock.outletId ? { outlet_id: stock.outletId } : {}),
  });
export const cancelInvoice = (deps: BoDeps, invoiceId: string, reason: string, requestId: string, keepGoods = false) =>
  call(deps, 'bo_ar_write', { op: 'invoice_cancel', invoice_id: invoiceId, reason, request_id: requestId, ...(keepGoods ? { keep_goods: true } : {}) });
export const creditNote = (deps: BoDeps, invoiceId: string, amountSen: number, reason: string, requestId: string, returns: Array<{ lineNo: number; qtyMilli: number }> = []) =>
  call(deps, 'bo_ar_write', {
    op: 'credit_note', invoice_id: invoiceId, amount_sen: amountSen, reason, request_id: requestId,
    ...(returns.length ? { returns: returns.map((r) => ({ line_no: r.lineNo, qty_milli: r.qtyMilli })) } : {}),
  });
export const writeOff = (deps: BoDeps, invoiceId: string, reason: string, requestId: string) =>
  call(deps, 'bo_ar_write', { op: 'writeoff', invoice_id: invoiceId, reason, request_id: requestId });
export const undoWriteOff = (deps: BoDeps, writeoffId: string) => call(deps, 'bo_ar_write', { op: 'writeoff_undo', writeoff_id: writeoffId });

export interface PaymentInput {
  requestId: string;
  customerId: string;
  date: string;
  method: Method;
  reference: string;
  amountSen: number;
  allocations: Array<{ invoiceId: string; sen: number }>;
  /** For a transfer or cheque: the account it went into (the first when not given). */
  bankId?: string | null;
  /** For cash: which till record it was, or that it never went into the drawer. */
  drawer?: FromDrawer;
  keptApart?: boolean;
}
export const recordPayment = (deps: BoDeps, p: PaymentInput) =>
  call<{ id: string; number: string }>(deps, 'bo_ar_write', {
    op: 'receipt', request_id: p.requestId, customer_id: p.customerId, date: p.date, method: p.method, reference: p.reference,
    ...(p.bankId ? { bank_account_id: p.bankId } : {}),
    ...drawerArgs(p.drawer),
    ...(p.keptApart ? { kept_apart: true } : {}),
    amount_sen: p.amountSen, allocations: p.allocations.map((a) => ({ invoice_id: a.invoiceId, sen: a.sen })),
  });
export const applyAdvance = (deps: BoDeps, receiptId: string, invoiceId: string, sen: number, requestId: string) =>
  call(deps, 'bo_ar_write', { op: 'apply', receipt_id: receiptId, invoice_id: invoiceId, sen, request_id: requestId });
export const takeOffInvoice = (deps: BoDeps, allocationId: string) => call(deps, 'bo_ar_write', { op: 'unapply', allocation_id: allocationId });
/** "I gave it back" was pressed by mistake: the payment never happened. */
export const notGivenBack = (deps: BoDeps, receiptId: string) => call(deps, 'bo_ar_write', { op: 'receipt_not_returned', receipt_id: receiptId });
/** `handedBack`: asked only for cash from before the books started. */
export const cancelPayment = (deps: BoDeps, receiptId: string, reason: string, back?: FromDrawer) =>
  call(deps, 'bo_ar_write', {
    op: 'receipt_cancel', receipt_id: receiptId, reason, ...(back ? { handed_back: true, ...drawerArgs(back) } : {}),
  });

/** The invoices that have been issued and still have money to pay. */
export const unpaidInvoices = (d: CustomerDetail): InvoiceRow[] => d.invoices.filter((i) => i.status === 'issued' && i.owedSen > 0);

/** Money shared out over unpaid invoices, oldest due first. */
export function spread(amountSen: number, invoices: Array<{ id: string; owedSen: number; dueDate: string | null }>): Array<{ invoiceId: string; sen: number }> {
  let left = amountSen;
  const out: Array<{ invoiceId: string; sen: number }> = [];
  for (const i of [...invoices].sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || a.id.localeCompare(b.id))) {
    const sen = Math.min(left, i.owedSen);
    if (sen > 0) out.push({ invoiceId: i.id, sen });
    left -= Math.max(sen, 0);
  }
  return out;
}

/** The line total as the server works it out: quantity in thousandths, rounded to whole sen. */
export const lineAmount = (qtyMilli: number, unitPriceSen: number): number => Math.round((qtyMilli * unitPriceSen) / 1000);
/** SST as the server works it out, line by line. */
export const lineSst = (amountSen: number, rateBp: number): number => Math.floor((amountSen * rateBp + 5000) / 10000);

/** "1.5" to 1500; null when it is not a quantity (more than 3 decimals, zero, not a number). */
export function parseQty(text: string): number | null {
  const m = /^\s*(\d{1,6})(?:\.(\d{1,3}))?\s*$/.exec(text);
  if (!m) return null;
  const milli = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
  return milli > 0 ? milli : null;
}
export const qtyText = (milli: number): string => String(milli / 1000);
