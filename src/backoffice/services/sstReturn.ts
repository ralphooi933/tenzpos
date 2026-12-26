import type { SstSummary } from './booksReports';
import type { Table } from './statementTables';
import { formatDateDMY } from '../../domain/time';

/* The figures a two-month SST-02 return needs, from the till and from invoices. Nothing is sent anywhere. */

const SOURCE = { sale: 'Till sales', refund: 'Till refunds and voids', invoice: 'Invoices', credit_note: 'Credit notes' } as const;

export interface SstFigures {
  /** Value and tax by rate, refunds and credit notes already taken off. Rate null: service charge that was taxed. */
  byRate: Array<{ rateBp: number | null; valueSen: number; sstSen: number }>;
  outputSstSen: number;
  exemptSen: number;
}

export function sstFigures(s: SstSummary): SstFigures {
  const rates = new Map<number | null, { rateBp: number | null; valueSen: number; sstSen: number }>();
  for (const r of s.rows) {
    const key = r.serviceCharge ? null : r.rateBp;
    const at = rates.get(key) ?? { rateBp: key, valueSen: 0, sstSen: 0 };
    at.valueSen += r.valueSen;
    at.sstSen += r.sstSen;
    rates.set(key, at);
  }
  const byRate = [...rates.values()].sort((a, b) => (b.rateBp ?? -1) - (a.rateBp ?? -1));
  return { byRate, outputSstSen: byRate.reduce((n, r) => n + r.sstSen, 0), exemptSen: rates.get(0)?.valueSen ?? 0 };
}

export const rateName = (rateBp: number | null): string =>
  rateBp === null ? 'Service charge that was taxed' : rateBp === 0 ? 'No SST (exempt or not taxable)' : `SST ${rateBp / 100}%`;

/** The return and payment are due by the last day of the month after the period. */
export function sstDue(to: string): string {
  const [y, m] = to.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
}

export function sstTable(s: SstSummary): Table {
  const f = sstFigures(s);
  return {
    title: `SST summary ${formatDateDMY(s.from)} to ${formatDateDMY(s.to)}`,
    columns: ['Value before SST', 'SST'],
    rows: [
      { label: 'For the return, by rate', values: [], style: 'head' },
      ...f.byRate.map((r) => ({ label: rateName(r.rateBp), values: [r.valueSen, r.sstSen] })),
      { label: 'Total', values: [f.byRate.reduce((n, r) => n + r.valueSen, 0), f.outputSstSen], style: 'total' },
      { label: 'Where it came from', values: [], style: 'head' },
      ...s.rows.map((r) => ({ label: `${SOURCE[r.source]}: ${rateName(r.serviceCharge ? null : r.rateBp)}`, values: [r.valueSen, r.sstSen] })),
      { label: 'Check against the books', values: [], style: 'head' },
      { label: 'SST the books recorded for this period', values: [null, s.booksSstSen] },
      { label: 'Difference from the total above', values: [null, f.outputSstSen - s.booksSstSen] },
    ],
  };
}
