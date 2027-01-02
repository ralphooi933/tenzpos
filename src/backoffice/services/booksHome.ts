import type { BoDeps } from '../deps';
import { dueBills } from './ap';
import { arOverview } from './booksAr';
import type { BooksStatus } from './books';
import { monthsSpan } from './booksPeriods';
import { profitAndLoss, type ProfitAndLoss } from './booksReports';
import { drawerCash, monthlyExpenses } from './moneyBooks';

/*
 * What Bookkeeping's first page shows: this month, the last six months, and what needs doing. Each part is read by itself, so
 * one that cannot be read (a person without the right, a shop without the add-on) leaves the others in place.
 */

export interface MonthFigures { from: string; inSen: number; outSen: number; profitSen: number }

export interface ToDo {
  key: string;
  text: string;
  detail?: string;
  path: string;
  /** Late, or wrong until it is done. */
  urgent: boolean;
}

export interface BooksHome {
  months: MonthFigures[];
  thisMonth: ProfitAndLoss | null;
  todo: ToDo[];
  /** Something could not be read. */
  partly: boolean;
}

const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;

export async function loadBooksHome(deps: BoDeps, status: BooksStatus, money: (sen: number) => string): Promise<BooksHome> {
  const [y, m] = status.today.split('-').map(Number) as [number, number];
  const start = status.startDate!.slice(0, 7);
  const span = (back: number) => monthsSpan(y, m - back, 1);
  // Two months to a question: the month, and the one before it to compare with.
  const pairs = [0, 2, 4].filter((back) => span(back).to.slice(0, 7) >= start);
  const [pls, bills, customers, drawer, monthly] = await Promise.all([
    Promise.allSettled(pairs.map((back) => profitAndLoss(deps, span(back).from, back === 0 ? status.today : span(back).to, span(back + 1)))),
    settle(dueBills(deps)),
    settle(arOverview(deps)),
    settle(drawerCash(deps)),
    settle(monthlyExpenses(deps)),
  ]);

  const months: MonthFigures[] = [];
  pls.forEach((r, i) => {
    if (r.status === 'rejected') return;
    const p = r.value;
    const back = pairs[i]!;
    months.push({ from: span(back).from, inSen: p.incomeSen, outSen: p.costSen + p.expenseSen, profitSen: p.profitSen });
    if (span(back + 1).from.slice(0, 7) >= start) {
      months.push({ from: span(back + 1).from, inSen: p.prevIncomeSen, outSen: p.prevCostSen + p.prevExpenseSen, profitSen: p.prevProfitSen });
    }
  });
  months.sort((a, b) => (a.from < b.from ? -1 : 1));

  const todo: ToDo[] = [];
  if (bills) {
    const late = bills.bills.filter((b) => (b.daysLate ?? 0) > 0);
    const soon = bills.bills.length - late.length;
    const owed = (list: typeof late) => list.reduce((a, b) => a + b.owedSen, 0);
    if (late.length) todo.push({ key: 'late', text: `${many(late.length, 'supplier bill is', 'supplier bills are')} late`, detail: money(owed(late)), path: '/books/pay', urgent: true });
    if (soon) todo.push({ key: 'due', text: `${many(soon, 'supplier bill', 'supplier bills')} to pay`, detail: money(bills.aging.notDueSen), path: '/books/pay', urgent: false });
  }
  if (customers) {
    const late = customers.customers.filter((c) => c.overdueSen > 0);
    if (late.length) {
      todo.push({ key: 'overdue', text: `${many(late.length, 'customer is', 'customers are')} late to pay you`, detail: money(late.reduce((a, c) => a + c.overdueSen, 0)), path: '/books/customers', urgent: true });
    }
  }
  if (monthly?.due.length) {
    todo.push({ key: 'monthly', text: `${many(monthly.due.length, 'monthly cost', 'monthly costs')} to record`, detail: 'Rent, wages and others you repeat', path: '/books/expenses', urgent: false });
  }
  if (drawer?.count) {
    todo.push({ key: 'drawer', text: `${many(drawer.count, 'cash movement', 'cash movements')} at the till to explain`, detail: 'Say what the money was for', path: '/books/drawer', urgent: false });
  }
  if (status.money?.toCheckSen) todo.push({ key: 'check', text: 'Amounts to check', detail: money(status.money.toCheckSen), path: '/books/accounts', urgent: true });
  if (!status.openingDone) {
    todo.push({ key: 'opening', text: 'Enter your opening balances', detail: 'What you had and owed on the first day', path: '/books/opening', urgent: false });
  }
  todo.sort((a, b) => Number(b.urgent) - Number(a.urgent));

  const now = pls[0];
  return {
    months,
    thisMonth: now?.status === 'fulfilled' ? now.value : null,
    todo,
    partly: pls.some((r) => r.status === 'rejected') || !bills || !customers || !drawer || !monthly,
  };
}

const settle = <T,>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
