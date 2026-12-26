import type { AccountDetail, AccountRow, Entry } from './books';
import type { CashFlow, ProfitAndLoss, Sheet } from './booksReports';
import { formatDateDMY } from '../../domain/time';
import { addDays } from './dashboardPeriod';

/*
 * Each statement as one table, used both on screen and in the Excel file, so the two cannot differ. A row with `accounts`
 * can be opened to see what is behind it. Money is in sen.
 */

export interface TableRow {
  label: string;
  values: Array<number | null>;
  /** A heading (no figures) or a total. */
  style?: 'head' | 'total';
  /** The accounts behind the figure, and the days they cover. */
  behind?: { accounts: string[]; from: string; to: string };
}

export interface Table { title: string; columns: string[]; rows: TableRow[] }

const span = (from: string, to: string): string => `${formatDateDMY(from)} to ${formatDateDMY(to)}`;
const head = (label: string): TableRow => ({ label, values: [], style: 'head' });
const total = (label: string, ...values: number[]): TableRow => ({ label, values, style: 'total' });

export function plTable(p: ProfitAndLoss): Table {
  const two = p.compareFrom !== null;
  const pick = (a: number, b: number) => (two ? [a, b] : [a]);
  const group = (type: string, title: string, label: string, cur: number, prev: number): TableRow[] => [
    head(title),
    ...p.rows.filter((r) => r.type === type).map((r) => ({
      label: r.name, values: pick(r.sen, r.prevSen), behind: { accounts: [r.id], from: p.from, to: p.to },
    })),
    total(label, ...pick(cur, prev)),
  ];
  return {
    title: 'Profit and loss',
    columns: two ? [span(p.from, p.to), span(p.compareFrom!, p.compareTo!)] : [span(p.from, p.to)],
    rows: [
      ...group('income', 'Money earned', 'Total earned', p.incomeSen, p.prevIncomeSen),
      ...group('cost_of_sales', 'Cost of what was sold', 'Total cost of what was sold', p.costSen, p.prevCostSen),
      total('Gross profit', ...pick(p.incomeSen - p.costSen, p.prevIncomeSen - p.prevCostSen)),
      ...group('expense', 'Running costs', 'Total running costs', p.expenseSen, p.prevExpenseSen),
      total(p.profitSen >= 0 ? 'Profit' : 'Loss', ...pick(p.profitSen, p.prevProfitSen)),
    ],
  };
}

/** `books` is where the books start, for what is behind a balance. */
export function sheetTable(now: Sheet, before: Sheet | null, pl: string[], books = '2000-01-01'): Table {
  const two = before !== null;
  const pick = (a: number, b: number) => (two ? [a, b] : [a]);
  const group = (type: 'asset' | 'liability' | 'equity'): TableRow[] => {
    const ids = [...new Map([...now.rows, ...(before?.rows ?? [])].filter((r) => r.type === type).map((r) => [r.id, r])).values()]
      .sort((a, b) => a.code.localeCompare(b.code));
    return ids.map((r) => ({
      label: r.name,
      values: pick(now.rows.find((x) => x.id === r.id)?.sen ?? 0, before?.rows.find((x) => x.id === r.id)?.sen ?? 0),
      behind: { accounts: [r.id], from: books, to: now.asOf },
    }));
  };
  const profit = (label: string, a: number, b: number, from: string, to: string): TableRow => ({
    label, values: pick(a, b), behind: pl.length ? { accounts: pl, from, to } : undefined,
  });
  const lastYearEnd = addDays(now.fyStart, -1);
  return {
    title: 'Balance sheet',
    columns: two ? [`On ${formatDateDMY(now.asOf)}`, `On ${formatDateDMY(before.asOf)}`] : [`On ${formatDateDMY(now.asOf)}`],
    rows: [
      head('What the business has'), ...group('asset'), total('Total it has', ...pick(now.assetsSen, before?.assetsSen ?? 0)),
      head('What the business owes'), ...group('liability'), total('Total it owes', ...pick(now.liabilitiesSen, before?.liabilitiesSen ?? 0)),
      head('What belongs to the owner'), ...group('equity'),
      profit('Profit from earlier years', now.earlierProfitSen, before?.earlierProfitSen ?? 0, books, lastYearEnd),
      profit('Profit this financial year', now.thisProfitSen, before?.thisProfitSen ?? 0, now.fyStart, now.asOf),
      total("Total owner's share", ...pick(now.equitySen, before?.equitySen ?? 0)),
      total('Owed plus owner\'s share', ...pick(now.liabilitiesSen + now.equitySen, (before?.liabilitiesSen ?? 0) + (before?.equitySen ?? 0))),
    ],
  };
}

export function cashTable(c: CashFlow, pl: string[], depreciation: string[], disposal: string[]): Table {
  const behind = (accounts: string[]) => (accounts.length ? { accounts, from: c.from, to: c.to } : undefined);
  const rows = (group: 'working' | 'fixed' | 'financing'): TableRow[] =>
    c.rows.filter((r) => r.group === group).map((r) => ({ label: r.name, values: [r.sen], behind: behind([r.id]) }));
  return {
    title: 'Cash flow',
    columns: [span(c.from, c.to)],
    rows: [
      head('Running the business'),
      { label: c.profitSen >= 0 ? 'Profit' : 'Loss', values: [c.profitSen], behind: behind(pl) },
      { label: 'Add back wear and tear (no money left the business)', values: [c.depreciationSen], behind: behind(depreciation) },
      { label: 'Add back loss or gain on things sold or thrown out', values: [c.disposalSen], behind: behind(disposal) },
      ...rows('working'),
      total('From running the business', c.operatingSen),
      head('Equipment, renovation and vehicles'),
      ...rows('fixed'),
      // The changes above include the wear and tear and the loss or gain, which used no money.
      { label: 'Take off what was added back above', values: [-(c.depreciationSen + c.disposalSen)] },
      total('From equipment and vehicles', c.investingSen),
      head('Loans and the owner'), ...rows('financing'), total('From loans and the owner', c.financingSen),
      total('Change in your money', c.changeSen),
      { label: 'Money at the start', values: [c.openingSen] },
      total('Money at the end', c.closingSen),
    ],
  };
}

export function trialTable(rows: AccountRow[], from: string, to: string): Table {
  const shown = rows.filter((r) => r.openingSen || r.debitSen || r.creditSen);
  const sum = (f: (r: AccountRow) => number) => shown.reduce((n, r) => n + f(r), 0);
  return {
    title: `Trial balance ${span(from, to)}`,
    columns: ['Debit', 'Credit'],
    rows: [
      ...shown.map((r) => ({
        label: `${r.code} ${r.name}`, values: [r.closingSen > 0 ? r.closingSen : 0, r.closingSen < 0 ? -r.closingSen : 0],
        behind: { accounts: [r.id], from, to },
      })),
      total('Total', sum((r) => Math.max(r.closingSen, 0)), sum((r) => Math.max(-r.closingSen, 0))),
    ],
  };
}

/** One account: its balance at the start, then every line with the balance after it. */
export function ledgerTable(d: AccountDetail, from: string, to: string): Table {
  return {
    title: `${d.code} ${d.name}, ${span(from, to)}`,
    columns: ['Debit', 'Credit', 'Balance'],
    rows: [
      { label: 'Balance at the start', values: [null, null, d.openingSen] },
      ...d.rows.map((r) => ({ label: `${formatDateDMY(r.date)} ${r.memo} (entry ${r.no})`, values: [r.debitSen, r.creditSen, r.balanceSen] })),
    ],
  };
}

export function journalTable(entries: Entry[], from: string, to: string): Table {
  return {
    title: `Journal ${span(from, to)}`,
    columns: ['Debit', 'Credit'],
    rows: entries.flatMap((e) => [
      head(`${formatDateDMY(e.date)} entry ${e.no}: ${e.memo}${e.late ? ' (late)' : ''}`),
      ...e.lines.map((l) => ({ label: `${l.code} ${l.name}`, values: [l.debitSen, l.creditSen] })),
    ]),
  };
}
