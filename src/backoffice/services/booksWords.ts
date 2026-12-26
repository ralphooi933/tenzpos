import type { CashFlow, ProfitAndLoss, Sheet } from './booksReports';
import { formatRM } from '../../domain/money';

/* The statements in plain words, for people who do not know accounting. */

const rm = (sen: number): string => formatRM(Math.abs(sen));

export function profitWords(p: ProfitAndLoss): string {
  if (p.incomeSen === 0 && p.costSen === 0 && p.expenseSen === 0) return 'Nothing was recorded in this period.';
  const spent = p.costSen + p.expenseSen;
  const largest = p.rows.filter((r) => r.type !== 'income' && r.sen > 0).sort((a, b) => b.sen - a.sen)[0];
  let out = `You ${p.profitSen >= 0 ? 'made' : 'lost'} ${rm(p.profitSen)}. You earned ${p.incomeSen < 0 ? '-' : ''}${rm(p.incomeSen)} and spent ${spent < 0 ? '-' : ''}${rm(spent)}`;
  out += largest ? `; the largest cost was ${largest.name} (${rm(largest.sen)}).` : '.';
  if (p.compareFrom) {
    const diff = p.profitSen - p.prevProfitSen;
    out += diff === 0 ? ' That is the same as the period before.' : ` That is ${rm(diff)} ${diff > 0 ? 'better' : 'worse'} than the period before.`;
  }
  return out;
}

export function sheetWords(s: Sheet): string {
  return `The business has ${s.assetsSen < 0 ? '-' : ''}${rm(s.assetsSen)} and owes ${s.liabilitiesSen < 0 ? '-' : ''}${rm(s.liabilitiesSen)}. `
    + `What is left for the owner is ${s.equitySen < 0 ? '-' : ''}${rm(s.equitySen)}.`;
}

export function cashWords(c: CashFlow): string {
  const moved = c.changeSen === 0 ? 'stayed the same' : `${c.changeSen > 0 ? 'went up' : 'went down'} by ${rm(c.changeSen)}`;
  return `Your money (cash and bank) ${moved}, to ${c.closingSen < 0 ? '-' : ''}${rm(c.closingSen)}. `
    + `Running the business ${c.operatingSen >= 0 ? 'brought in' : 'used'} ${rm(c.operatingSen)}.`;
}
