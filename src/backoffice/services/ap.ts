import type { PhotoUsage } from '../../shared/billPhoto';
import { photoRpc } from './billPhotos';
import type { BoDeps } from '../deps';
import { NOT_ALLOWED, sayRefusal } from './refusal';
import { drawerArgs, type FromDrawer } from './moneyBooks';

/*
 * Supplier bills and payments (accounts payable). The server does all the work and all the checking: bo_ap reads, bo_ap_write
 * changes. Amounts are whole sen.
 */

export interface ApSupplier {
  id: string;
  name: string;
  active: boolean;
  registrationNo: string;
  tin: string;
  sstNo: string;
  termsDays: number;
  bankName: string;
  accountName: string;
  accountNoMasked: string;
  owedSen: number | null;
}

export interface ApInfo {
  available: boolean;
  setUp: boolean;
  today: string;
  isOwner: boolean;
  canApprove: boolean;
  accounts: Array<{ id: string; code: string; name: string; systemKey: string | null }>;
  suppliers: ApSupplier[];
}

export interface Bill {
  id: string;
  kind: 'bill' | 'credit';
  supplierId: string | null;
  supplier: string;
  supplierName: string;
  number: string;
  date: string;
  dueDate: string | null;
  totalSen: number;
  sstSen: number;
  einvoiceUuid: string;
  note: string;
  poId: string | null;
  status: 'draft' | 'approved' | 'cancelled';
  settledSen: number;
  owedSen: number;
  enteredBy: string;
  enteredByMe: boolean;
  version: number;
  approvedBy: string;
  selfApproved: boolean;
  cancelReason: string;
  daysLate?: number;
  /** A bill dated before the books started, for goods that partly arrived since: what belongs in the opening balances. */
  openingSen?: number;
  bookedOnStart?: boolean;
}

export interface Duplicate { id: string; number: string; date: string; totalSen: number; supplier: string; why: 'number' | 'amount' }

export interface MatchItem {
  poLineId: string;
  description: string;
  soldBy: string;
  orderedQty: number;
  receivedQty: number;
  billedQty: number;
  orderCostSen: number;
  receivedCostSen: number;
  billedCostSen: number;
  qtyDiffers: boolean;
  priceDiffers: boolean;
}

export interface BillDetail extends Bill {
  lines: Array<{ accountId: string; account: string; amountSen: number; description: string }>;
  receiptIds: string[];
  match: { differenceSen: number; differs: boolean; items: MatchItem[] };
  duplicates: Duplicate[];
  paid: Array<{ paymentId: string | null; creditId: string | null; billId: string; amountSen: number; date: string; how: string; number: string }>;
}

export interface Delivery {
  receiptId: string;
  poId: string;
  po: string;
  receiptNo: number;
  date: string;
  totalSen: number;
  lines: Array<{ poLineId: string; description: string; soldBy: string; qty: number; unitCostSen: number; orderedQty: number; orderCostSen: number }>;
}

export interface Payment {
  id: string;
  supplierId: string;
  supplier: string;
  date: string;
  method: PayMethod;
  reference: string;
  totalSen: number;
  status: 'done' | 'undone';
  undoneReason: string;
  bankName: string | null;
  bills: Array<{ billId: string; number: string; amountSen: number }>;
}

export type PayMethod = 'bank' | 'cheque' | 'cash_drawer';
export const METHOD_LABELS: Record<PayMethod, string> = { bank: 'Bank transfer', cheque: 'Cheque', cash_drawer: 'Cash from the drawer' };

export interface Due {
  today: string;
  bills: Bill[];
  aging: Record<'notDueSen' | 'd30Sen' | 'd60Sen' | 'd90Sen' | 'over90Sen' | 'totalSen', number>;
  unusedCreditSen: number;
}

export interface Statement {
  from: string;
  to: string;
  openingSen: number;
  closingSen: number;
  rows: Array<{ key: string; date: string; what: string; ref: string; amountSen: number; balanceSen: number; ticked: boolean }>;
}

const call = <T,>(deps: BoDeps, fn: 'bo_ap' | 'bo_ap_write' | 'bo_ap_photo' | 'bo_ap_photo_prune', p: Record<string, unknown>): Promise<T> =>
  sayRefusal(NOT_ALLOWED, () => deps.gw.rpc<T>(fn, { p }));


export const newRequestId = () => crypto.randomUUID();

export const apInfo = (deps: BoDeps) => call<ApInfo>(deps, 'bo_ap', { op: 'info' });
export const listBills = (deps: BoDeps, status: 'all' | 'draft' | 'unpaid' | 'credit', offset = 0, supplierId?: string) =>
  call<{ rows: Bill[]; drafts: number }>(deps, 'bo_ap', { op: 'list', status, offset, ...(supplierId ? { supplier_id: supplierId } : {}) });
export const getBill = (deps: BoDeps, id: string) => call<BillDetail>(deps, 'bo_ap', { op: 'bill', id });
export const deliveries = async (deps: BoDeps, supplierId: string, billId?: string) =>
  (await call<{ rows: Delivery[] }>(deps, 'bo_ap', { op: 'deliveries', supplier_id: supplierId, ...(billId ? { bill_id: billId } : {}) })).rows;
export const dueBills = (deps: BoDeps) => call<Due>(deps, 'bo_ap', { op: 'due' });
export const listPayments = async (deps: BoDeps) => (await call<{ rows: Payment[] }>(deps, 'bo_ap', { op: 'payments' })).rows;
export const statement = (deps: BoDeps, supplierId: string, from: string, to: string) =>
  call<Statement>(deps, 'bo_ap', { op: 'statement', supplier_id: supplierId, from, to });
export const fullBank = (deps: BoDeps, supplierId: string) =>
  call<{ bankName: string; accountName: string; accountNo: string }>(deps, 'bo_ap', { op: 'bank', supplier_id: supplierId });

export interface DraftInput {
  id?: string;
  version?: number;
  requestId: string;
  kind: 'bill' | 'credit';
  supplierId: string | null;
  supplierName: string;
  number: string;
  date: string;
  dueDate: string;
  totalSen: number;
  sstSen: number;
  einvoiceUuid: string;
  note: string;
  lines: Array<{ accountId: string; amountSen: number; description: string }>;
  receiptIds: string[];
  poId: string | null;
  items: Array<{ poLineId: string; qty: number; unitCostSen: number }>;
}

export const saveDraft = (deps: BoDeps, d: DraftInput) =>
  call<{ id: string; duplicates: Duplicate[] }>(deps, 'bo_ap_write', {
    op: 'save', ...(d.id ? { id: d.id, version: d.version } : { request_id: d.requestId }), kind: d.kind, supplier_id: d.supplierId,
    supplier_name: d.supplierName, number: d.number, date: d.date, due_date: d.dueDate || null, total_sen: d.totalSen, sst_sen: d.sstSen,
    einvoice_uuid: d.einvoiceUuid, note: d.note, po_id: d.poId,
    lines: d.lines.map((l) => ({ account_id: l.accountId, amount_sen: l.amountSen, description: l.description })),
    receipt_ids: d.receiptIds, items: d.items.map((i) => ({ po_line_id: i.poLineId, qty: i.qty, unit_cost_sen: i.unitCostSen })),
  });

export interface ApproveChecks { own?: boolean; duplicate?: boolean; difference?: boolean; apply?: Array<{ billId: string; amountSen: number }> }

export const approveBill = (deps: BoDeps, id: string, version: number, c: ApproveChecks = {}) =>
  call<{ id: string }>(deps, 'bo_ap_write', {
    op: 'approve', id, version, confirm_own: c.own === true, confirm_duplicate: c.duplicate === true, confirm_difference: c.difference === true,
    apply: (c.apply ?? []).map((a) => ({ ap_bill_id: a.billId, amount_sen: a.amountSen })),
  });
export const discardDraft = (deps: BoDeps, id: string) => call(deps, 'bo_ap_write', { op: 'discard', id });
export const cancelBill = (deps: BoDeps, id: string, reason: string) => call(deps, 'bo_ap_write', { op: 'cancel', id, reason });
export const spendCredit = (deps: BoDeps, creditId: string, requestId: string, apply: Array<{ billId: string; amountSen: number }>) =>
  call(deps, 'bo_ap_write', { op: 'apply_credit', id: creditId, request_id: requestId, apply: apply.map((a) => ({ ap_bill_id: a.billId, amount_sen: a.amountSen })) });

export const paySupplier = (deps: BoDeps, p: {
  requestId: string; supplierId: string; method: PayMethod; date: string; reference: string; drawer?: FromDrawer;
  bankId?: string | null;
  /** A line of a bank statement this payment records; it is matched to it. */
  bankLineId?: string | null;
  bills: Array<{ billId: string; amountSen: number }>;
}) =>
  call<{ id: string }>(deps, 'bo_ap_write', {
    op: 'pay', request_id: p.requestId, supplier_id: p.supplierId, method: p.method, date: p.date, reference: p.reference,
    ...drawerArgs(p.drawer), ...(p.bankId ? { bank_account_id: p.bankId } : {}),
    ...(p.bankLineId ? { bank_line_id: p.bankLineId } : {}), allocations: p.bills.map((b) => ({ ap_bill_id: b.billId, amount_sen: b.amountSen })),
  });
export const undoPayment = (deps: BoDeps, id: string, reason: string) => call(deps, 'bo_ap_write', { op: 'undo_payment', id, reason });
export const tickRow = (deps: BoDeps, key: string, ticked: boolean) => call(deps, 'bo_ap_write', { op: 'tick', key, ticked });

export const saveSupplierDetails = (deps: BoDeps, supplierId: string, d: { registrationNo: string; tin: string; sstNo: string; termsDays: number }) =>
  call(deps, 'bo_ap_write', { op: 'supplier_details', supplier_id: supplierId, registration_no: d.registrationNo, tin: d.tin, sst_no: d.sstNo, terms_days: d.termsDays });
export const saveSupplierBank = (deps: BoDeps, supplierId: string, b: { bankName: string; accountName: string; accountNo: string }) =>
  call(deps, 'bo_ap_write', { op: 'supplier_bank', supplier_id: supplierId, bank_name: b.bankName, account_name: b.accountName, account_no: b.accountNo });

export interface BillPhotoList {
  usage: PhotoUsage;
  /** No more pages can be added (cancelled, or approved with its pages). */
  locked: boolean;
  rows: Array<{
    id: string; page: number; mime: string; quality: 'good' | 'unclear' | 'pdf'; problem: string; acceptedReason: string; acceptedBy: string;
    /** The picture was removed from the device to make room (its copy was saved first). */
    removedAt?: string | null; removedBy?: string;
    /** The picture is not here: it stayed on the old tablet when the shop moved. */
    missing?: boolean;
    /** Its file never arrived: nothing to show, and it can be replaced. */
    pending?: boolean;
  }>;
}

const photoCall = <T,>(deps: BoDeps, p: Record<string, unknown>) => call<T>(deps, 'bo_ap_photo', p);
export const listPhotos = (deps: BoDeps, billId: string) => photoCall<BillPhotoList>(deps, { op: 'list', bill_id: billId });
export const getPhoto = (deps: BoDeps, id: string) =>
  sayRefusal(NOT_ALLOWED, () => photoRpc<{ mime: string; data: string }>(deps, 'bo_ap_photo', { op: 'get', id }));
export const removePhoto = (deps: BoDeps, id: string) => photoCall(deps, { op: 'remove', id });
export const acceptPhoto = (deps: BoDeps, id: string, reason: string) => photoCall(deps, { op: 'accept', id, reason });

/** Old pictures that may be removed from this device (Solo, owner only). */
export const removablePhotos = async (deps: BoDeps) =>
  (await photoCallPrune<{ rows: Array<{ id: string; date: string; supplier: string; number: string; page: number; mime: string; size: number }> }>(deps, { op: 'list' })).rows;
export const removePhotos = (deps: BoDeps, ids: string[]) => photoCallPrune<{ removed: number }>(deps, { op: 'remove', ids });
const photoCallPrune = <T,>(deps: BoDeps, p: Record<string, unknown>) => call<T>(deps, 'bo_ap_photo_prune', p);
