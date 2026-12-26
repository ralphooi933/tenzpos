import { photoRpc } from './billPhotos';
import type { BoDeps } from '../deps';
import { NOT_ALLOWED_BOOKS, sayRefusal } from './refusal';
import type { StatementLine } from './statementCsv';

/*
 * Bank, cash and expenses (bookkeeping add-on). The server does all the work: bo_money reads, bo_money_write changes.
 * Every write that creates something carries a request id, so a double tap creates it once.
 */

/** The kinds of expense, in plain words. The server has the same list (app.b5_category). */
export const CATEGORIES = [
  ['rent', 'Rent'],
  ['stall_rent', 'Stall or booth rent'],
  ['wages', 'Salaries and wages'],
  ['helpers', 'Helpers'],
  ['epf', 'EPF, SOCSO and EIS'],
  ['utilities', 'Electricity and water'],
  ['phone', 'Phone and internet'],
  ['marketing', 'Marketing'],
  ['repairs', 'Repairs and maintenance'],
  ['supplies', 'Packaging and supplies'],
  ['transport', 'Transport'],
  ['bank_fees', 'Bank and payment fees'],
  ['licences', 'Licences and permits'],
  ['stock', 'Stock or ingredients bought'],
  ['other', 'Other'],
] as const;

export const categoryLabel = (key: string): string => CATEGORIES.find((c) => c[0] === key)?.[1] ?? key;

export type PaidFrom = 'drawer' | 'petty' | 'bank' | 'own';
export const PAID_FROM: Array<[PaidFrom, string]> = [
  ['drawer', 'The cash drawer'],
  ['petty', 'Petty cash'],
  ['bank', 'The bank'],
  ['own', 'My own money'],
];
export const paidFromLabel = (p: string): string => PAID_FROM.find((x) => x[0] === p)?.[1] ?? p;

export interface BankAccount {
  id: string;
  name: string;
  bankName: string;
  last4: string | null;
  main: boolean;
  active: boolean;
  balanceSen: number | null;
}

export const bankLabel = (b: BankAccount): string => (b.last4 ? `${b.name} (**** ${b.last4})` : b.name);

export type Pots = Record<
  'cashSen' | 'pettySen' | 'card_clearingSen' | 'ewallet_clearingSen' | 'other_clearingSen' | 'unexplainedSen' | 'mainBankSen',
  number
>;

export interface MoneyOverview {
  available: boolean;
  /** An Event shop without the add-on: only an event's costs can be recorded. */
  eventCostsOnly?: boolean;
  setUp: boolean;
  enabled: boolean;
  today: string;
  startDate: string | null;
  /** False: the shop has no till, so there is no till record to name. */
  hasTill?: boolean;
  /** False: this person may not record the owner's money or opening balances. */
  canOwnerMoney?: boolean;
  banks: BankAccount[];
  pots: Pots | null;
}

export interface Expense {
  id: string;
  date: string;
  amountSen: number;
  category: string;
  paidFrom: PaidFrom;
  bankName: string | null;
  payee: string;
  note: string;
  eventId: string | null;
  photoId: string | null;
  atTill: boolean;
  by: string;
  cancelled: boolean;
  cancelReason: string | null;
}

export interface Monthly { id: string; category: string; amountSen: number; day: number; paidFrom: PaidFrom; bankId: string | null; payee: string; note: string }
export interface Due { id: string; month: string; date: string; category: string; amountSen: number; paidFrom: PaidFrom; bankId: string | null; payee: string; note: string }

/** Something the till saw move that may need explaining. `sen` is into the drawer (+) or out of it (-). */
export interface TillItem {
  kind: 'cash' | 'count' | 'gap';
  id: string;
  day: string;
  sen: number;
  /** What no record has named yet (never negative). */
  openSen: number;
  reason: string;
  staff: string;
  /** A drawer change at the books' first shift: another outlet may still have to open with the rest of the opening cash. */
  firstShift?: boolean;
}
/** A record that went through the drawer and names no till record yet. */
export interface DrawerRecord { kind: string; id: string; day: string; sen: number; what: string }

export interface Drawer {
  startDate: string | null;
  hasTill: boolean;
  /** Positive: more has left the drawer than anything explains. */
  unexplainedSen: number;
  count: number;
  items: TillItem[];
  records: DrawerRecord[];
  manyOutlets: boolean;
  sorted: Array<{ id: string; day: string | null; sen: number; what: string }>;
}

export interface ShiftCash {
  id: string; day: string; countedSen: number; floatSen: number; leftSen: number; suggestSen: number;
  /**
   * A closing to ask about: no shift is open, and it is its outlet's last, within 7 days of the shop's latest closing.
   */
  usual: boolean;
  /** The outlet's name, when the shop has more than one. */
  outlet: string | null;
}

/** Which till record a back-office record was (only for the "to explain" list), or the shift after whose closing it happened. */
export interface TillLink { kind: TillItem['kind']; id: string }
export interface FromDrawer { link?: TillLink; afterShiftId?: string }
export const drawerArgs = (x: FromDrawer = {}) => ({
  ...(x.link ? { link: x.link } : {}), ...(x.afterShiftId ? { after_shift_id: x.afterShiftId } : {}),
});

export interface Move { id: string; date: string; amountSen: number; feeSen: number; from: string; to: string; note: string; by: string; cancelled: boolean }

export interface CashBook {
  openingSen: number;
  rows: Array<{ date: string; memo: string; inSen: number; outSen: number; balanceSen: number }>;
}

export interface BankLine { id: string; date: string; description: string; sen: number }
export interface BankCheck {
  booksSen: number;
  bookOnlySen: number;
  bankOnlySen: number;
  bankOnlyCount: number;
  adjustedSen: number;
  statementSen: number | null;
  fileBalanceSen: number | null;
  bankLines: BankLine[];
  bookLines: Array<{ id: string; date: string; memo: string; sen: number }>;
  suggestions: Array<{ bankLineId: string; journalLineId: string }>;
  matched: BankLine[];
  uploads: Array<{ batchId: string; at: string; lines: number; from: string; to: string }>;
}

export interface EventProfit {
  salesSen: number;
  stallSen: number;
  helpersSen: number;
  otherSen: number;
  stockSen: number;
  stockBoughtSen: number;
  soldCostSen: number;
  itemsWithoutCost: number;
  profitSen: number;
  from: string;
  to: string;
  expenses: Expense[];
}

const call = <T,>(deps: BoDeps, fn: 'bo_money' | 'bo_money_write', p: Record<string, unknown>): Promise<T> =>
  sayRefusal(NOT_ALLOWED_BOOKS, () => deps.gw.rpc<T>(fn, { p }));

const read = <T>(deps: BoDeps, p: Record<string, unknown>) => call<T>(deps, 'bo_money', p);
const write = <T = { id: string }>(deps: BoDeps, p: Record<string, unknown>) => call<T>(deps, 'bo_money_write', p);

export const moneyOverview = (deps: BoDeps) => read<MoneyOverview>(deps, { op: 'overview' });
export const listExpenses = async (deps: BoDeps, from: string, to: string) => (await read<{ rows: Expense[] }>(deps, { op: 'expenses', from, to })).rows;
export const receiptPhoto = (deps: BoDeps, expenseId: string) =>
  sayRefusal(NOT_ALLOWED_BOOKS, () => photoRpc<{ mime: string; data: string; pending?: undefined } | { pending: true } | null>(deps, 'bo_money', { op: 'photo', id: expenseId }));
export const monthlyExpenses = (deps: BoDeps) => read<{ rows: Monthly[]; due: Due[] }>(deps, { op: 'recurring' });
export const drawerCash = (deps: BoDeps) => read<Drawer>(deps, { op: 'drawer' });
export const closedShifts = async (deps: BoDeps) => (await read<{ rows: ShiftCash[] }>(deps, { op: 'shifts' })).rows;
export const listMoves = async (deps: BoDeps, from: string, to: string) => (await read<{ rows: Move[] }>(deps, { op: 'moves', from, to })).rows;
export const cashBook = (deps: BoDeps, pot: 'cash' | 'petty' | 'bank', bankId: string | null, from: string, to: string) =>
  read<CashBook>(deps, { op: 'cashbook', pot, from, to, ...(bankId ? { bank_account_id: bankId } : {}) });
export const bankCheck = (deps: BoDeps, bankId: string, date: string) => read<BankCheck>(deps, { op: 'bank_check', bank_account_id: bankId, date });
export const eventProfit = (deps: BoDeps, eventId: string) => read<EventProfit>(deps, { op: 'event_profit', event_id: eventId });

export interface NewExpense {
  requestId: string;
  date: string;
  amountSen: number;
  category: string;
  paidFrom: PaidFrom;
  bankId?: string | null;
  payee?: string;
  note?: string;
  drawer?: FromDrawer;
  eventId?: string;
  recurringId?: string;
  recurringMonth?: string;
  bankLineId?: string;
}

export const addExpense = (deps: BoDeps, x: NewExpense) =>
  write(deps, {
    op: 'expense_add', request_id: x.requestId, date: x.date, amount_sen: x.amountSen, category: x.category, paid_from: x.paidFrom,
    bank_account_id: x.bankId || null, payee: x.payee ?? '', note: x.note ?? '', ...drawerArgs(x.drawer),
    event_id: x.eventId || null,
    ...(x.recurringId ? { expense_recurring_id: x.recurringId, recurring_month: x.recurringMonth } : {}),
    ...(x.bankLineId ? { bank_line_id: x.bankLineId } : {}),
  });

export type Pot = 'cash' | 'petty' | 'bank' | 'owner' | 'card_clearing' | 'ewallet_clearing' | 'other_clearing' | 'other_income' | 'opening';

export interface NewMove {
  requestId: string;
  date: string;
  amountSen: number;
  feeSen?: number;
  from: Pot;
  to: Pot;
  fromBankId?: string | null;
  toBankId?: string | null;
  note?: string;
  drawer?: FromDrawer;
  bankLineId?: string;
}

export const addMove = (deps: BoDeps, m: NewMove) =>
  write(deps, {
    op: 'move_add', request_id: m.requestId, date: m.date, amount_sen: m.amountSen, fee_sen: m.feeSen ?? 0, from: m.from, to: m.to,
    from_bank_account_id: m.fromBankId || null, to_bank_account_id: m.toBankId || null, note: m.note ?? '',
    ...drawerArgs(m.drawer),
    ...(m.bankLineId ? { bank_line_id: m.bankLineId } : {}),
  });

/** Says which till record a record already written down was; `left`: nobody knows. */
export const linkRecord = (deps: BoDeps, recordKind: string, recordId: string | null, link: TillLink) =>
  write(deps, { op: 'link', record_kind: recordKind, record_id: recordId, link });
export const unlinkRecord = (deps: BoDeps, id: string) => write(deps, { op: 'unlink', id });

export const cancelExpense = (deps: BoDeps, id: string, reason: string) => write(deps, { op: 'expense_cancel', id, reason });
export const cancelMove = (deps: BoDeps, id: string, reason: string) => write(deps, { op: 'move_cancel', id, reason });
export const saveMonthly = (deps: BoDeps, m: Omit<Monthly, 'id'> & { requestId: string }) =>
  write(deps, {
    op: 'recurring_save', request_id: m.requestId, category: m.category, amount_sen: m.amountSen, day: m.day, paid_from: m.paidFrom,
    bank_account_id: m.bankId, payee: m.payee, note: m.note,
  });
export const stopMonthly = (deps: BoDeps, id: string) => write(deps, { op: 'recurring_stop', id });
export const skipMonth = (deps: BoDeps, id: string, month: string) => write(deps, { op: 'recurring_skip', id, month });
export const addBankAccount = (deps: BoDeps, requestId: string, name: string, bankName: string, number: string) =>
  write(deps, { op: 'bank_add', request_id: requestId, name, bank_name: bankName, number });
export const editBankAccount = (deps: BoDeps, b: BankAccount, name: string, active: boolean) =>
  write(deps, { op: 'bank_edit', id: b.id, name, bank_name: b.bankName, active });
export const importStatement = (deps: BoDeps, bankId: string, lines: StatementLine[]) =>
  write<{ added: number; already: number; beforeStart: number }>(deps, { op: 'statement_import', bank_account_id: bankId, rows: lines });
export const removeUpload = (deps: BoDeps, batchId: string) => write<{ removed: number }>(deps, { op: 'statement_remove', batch_id: batchId });
export const saveStatementBalance = (deps: BoDeps, requestId: string, bankId: string, date: string, balanceSen: number) =>
  write(deps, { op: 'statement_balance', request_id: requestId, bank_account_id: bankId, date, balance_sen: balanceSen });
export const matchLines = (deps: BoDeps, pairs: Array<{ bankLineId: string; journalLineIds: string[] }>) =>
  write<{ matched: number }>(deps, { op: 'match', pairs: pairs.map((p) => ({ bank_line_id: p.bankLineId, journal_line_ids: p.journalLineIds })) });
export const unmatchLine = (deps: BoDeps, bankLineId: string) => write(deps, { op: 'unmatch', bank_line_id: bankLineId });
