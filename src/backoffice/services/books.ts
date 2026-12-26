import type { BoDeps } from '../deps';
import { NOT_ALLOWED_BOOKS, sayRefusal } from './refusal';

/*
 * The books (bookkeeping add-on). The server does all the work: bo_books reads, bo_books_write changes. Posting from the
 * sales happens there too; `update` here only asks it to catch up.
 */

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'cost_of_sales' | 'expense';

export const TYPE_LABELS: Record<AccountType, string> = {
  asset: 'What the business has',
  liability: 'What the business owes',
  equity: 'What the owner put in and kept',
  income: 'Money earned',
  cost_of_sales: 'Cost of what was sold',
  expense: 'Running costs',
};

/** 1 when a balance grows with debits, -1 when with credits: plain views show a growing balance as positive. */
export const signOf = (type: AccountType): 1 | -1 => (type === 'liability' || type === 'equity' || type === 'income' ? -1 : 1);

export interface BooksError { source: string; date: string; message: string; attempts: number }

export interface BooksStatus {
  available: boolean;
  setUp: boolean;
  enabled: boolean;
  today: string;
  isOwner: boolean;
  /** The owner, or the team member named as accountant. */
  canJournal: boolean;
  startDate?: string;
  fyStartMonth?: number;
  fyStart?: string;
  clearedBefore?: string | null;
  accountant?: string | null;
  waiting?: number;
  errorCount?: number;
  errors?: BooksError[];
  openingDone?: boolean;
  /** First day of each locked month. */
  locked?: string[];
  money?: Record<'cashSen' | 'bankSen' | 'notBankedSen' | 'owedToYouSen' | 'youOweSen' | 'sstSen' | 'customerMoneySen' | 'stockSen' | 'toCheckSen' | 'unexplainedSen', number>;
  team?: Array<{ id: string; email: string }>;
  /** A lock is waiting for older records to be posted first. */
  catchingUp?: boolean;
}

export interface AccountRow {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  systemKey: string | null;
  hidden: boolean;
  openingSen: number;
  debitSen: number;
  creditSen: number;
  closingSen: number;
}

export interface AccountLine {
  entryId: string;
  no: number;
  date: string;
  happened: string;
  late: boolean;
  source: string;
  memo: string;
  debitSen: number;
  creditSen: number;
  balanceSen: number;
}

export interface AccountDetail { id: string; code: string; name: string; type: AccountType; openingSen: number; rows: AccountLine[] }

export interface Entry {
  id: string;
  no: number;
  date: string;
  happened: string;
  late: boolean;
  source: string;
  memo: string;
  by: string;
  reverses: string | null;
  reversed: boolean;
  lines: Array<{ account: string; code: string; name: string; debitSen: number; creditSen: number }>;
}

export interface CheckRow {
  key: string;
  label: string;
  posSen: number;
  booksSen: number;
  diffSen: number;
  /** The same accounts moved by other entries (journals), not in the comparison. */
  otherSen: number;
  at: 'period' | 'end';
}

export interface Check { from: string; to: string; rows: CheckRow[]; waiting: number; failed: number; clearedBefore: string | null }

export interface Opening {
  suggest: Record<string, number>;
  current: Record<string, number> | null;
  /** The till's first float does not match the opening cash, by `sen`. */
  firstShift: { floatSen: number; sen: number; atStart: boolean } | null;
}

const call = <T,>(deps: BoDeps, fn: 'bo_books' | 'bo_books_write', p: Record<string, unknown>): Promise<T> =>
  sayRefusal(NOT_ALLOWED_BOOKS, () => deps.gw.rpc<T>(fn, { p }));

export const booksStatus = (deps: BoDeps) => call<BooksStatus>(deps, 'bo_books', { op: 'status' });
export const enableBooks = (deps: BoDeps, startDate?: string, fyStartMonth?: number) =>
  call<BooksStatus>(deps, 'bo_books_write', { op: 'enable', ...(startDate ? { start_date: startDate } : {}), ...(fyStartMonth ? { fy_start_month: fyStartMonth } : {}) });
export const disableBooks = (deps: BoDeps) => call<BooksStatus>(deps, 'bo_books_write', { op: 'disable' });
export const setFinancialYear = (deps: BoDeps, month: number) => call<BooksStatus>(deps, 'bo_books_write', { op: 'fy', fy_start_month: month });
export const setAccountant = (deps: BoDeps, userId: string | null) => call<BooksStatus>(deps, 'bo_books_write', { op: 'accountant', user_id: userId });

export interface Progress { posted: number; failed: number; remaining: number }

/** Asks the server to post what is waiting, a few hundred records at a time, until there is nothing left. */
export async function updateBooks(deps: BoDeps, onProgress?: (done: number) => void): Promise<Progress> {
  let posted = 0;
  let failed = 0;
  for (;;) {
    const r = await call<Progress>(deps, 'bo_books_write', { op: 'refresh' });
    posted += r.posted;
    failed += r.failed;
    onProgress?.(posted);
    if (r.remaining === 0 || r.posted === 0) return { posted, failed, remaining: r.remaining };
  }
}

export const accounts = async (deps: BoDeps, from: string, to: string): Promise<AccountRow[]> =>
  (await call<{ rows: AccountRow[] }>(deps, 'bo_books', { op: 'trial', from, to })).rows;
export const accountDetail = (deps: BoDeps, account: string, from: string, to: string, offset = 0) =>
  call<AccountDetail>(deps, 'bo_books', { op: 'account', account, from, to, offset });
export const entries = async (deps: BoDeps, from: string, to: string, offset = 0): Promise<Entry[]> =>
  (await call<{ rows: Entry[] }>(deps, 'bo_books', { op: 'entries', from, to, offset })).rows;
export const checkBooks = (deps: BoDeps, from: string, to: string) => call<Check>(deps, 'bo_books', { op: 'check', from, to });
export const openingBalances = (deps: BoDeps) => call<Opening>(deps, 'bo_books', { op: 'opening' });
export const saveOpening = (deps: BoDeps, amounts: Record<string, number>) =>
  call<{ differenceSen: number }>(deps, 'bo_books_write', { op: 'opening', amounts });
export const addAccount = (deps: BoDeps, name: string, type: AccountType) => call<{ id: string; code: string }>(deps, 'bo_books_write', { op: 'account_add', name, type });
export const renameAccount = (deps: BoDeps, id: string, name: string) => call(deps, 'bo_books_write', { op: 'account_rename', id, name });
export const hideAccount = (deps: BoDeps, id: string, hidden: boolean) => call(deps, 'bo_books_write', { op: 'account_hide', id, hidden });

export interface ManualLine { account: string; debit_sen: number; credit_sen: number }
export const saveJournal = (deps: BoDeps, date: string, reason: string, lines: ManualLine[], requestId: string) =>
  call<{ entry: string }>(deps, 'bo_books_write', { op: 'manual', request_id: requestId, date, reason, lines });
export const reverseEntry = (deps: BoDeps, entryId: string, reason: string) => call(deps, 'bo_books_write', { op: 'reverse', entry_id: entryId, reason });
export const lockMonth = (deps: BoDeps, month: string, reason: string, acceptErrors = false) =>
  call<BooksStatus>(deps, 'bo_books_write', { op: 'lock', month, reason, ...(acceptErrors ? { accept_errors: true } : {}) });
export const unlockMonth = (deps: BoDeps, month: string, reason: string) => call<BooksStatus>(deps, 'bo_books_write', { op: 'unlock', month, reason });
