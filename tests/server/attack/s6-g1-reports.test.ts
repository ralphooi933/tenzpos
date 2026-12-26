import { describe, expect, it } from 'vitest';
import { expected, myt, randomTrade, report, rpc, rows, sum, world } from './s6-kit';

const w = world();
const R = ['2026-11-20', '2026-11-30'] as const;
const KEYS = ['bills', 'billTotalSen', 'voids', 'refunds', 'refundedSen', 'discountSen', 'netSen', 'sstSen', 'serviceChargeSen', 'roundingSen', 'revenueSen', 'costSen', 'profitSen'] as const;

describe('g1 report figures on random trade', () => {
  for (const seed of [1, 2, 3, 4]) {
    it(`g1-fig seed ${seed}: every sales report equals the hand model, the dashboard and the daily report`, async () => {
      const m = await randomTrade(w, seed, 40);
      const bad: string[] = [];
      const eq = (what: string, got: unknown, want: unknown) => { if (got !== want) bad.push(`${what}: got ${got} want ${want}`); };
      const days = [...new Set([...m.sales.map((s) => s.d), ...m.refunds.map((x) => x.d)])].sort();
      const flagged = await rows(w, `select review_flags from sales where cardinality(review_flags) > 0`);
      for (const outlet of [null, w.A, w.B]) {
        const o = outlet === null ? 'all' : outlet === w.A ? 'A' : 'B';
        const e = expected(m, ...R, outlet);
        const summary = (await report(w, 'sales_summary', ...R, outlet)).rows as any[];
        for (const k of KEYS) eq(`${o} summary.${k}`, sum(summary, (x) => x[k]), e[k]);
        for (const d of days) {
          const ed = expected(m, d, d, outlet);
          const row = summary.find((x) => x.date === d);
          for (const k of KEYS) eq(`${o} ${d} summary.${k}`, row?.[k] ?? 0, ed[k]);
        }
        const core = (await rpc<any[]>(w, w.owner, 'bo_sales_summary($1::date, $2::date, $3::uuid)', [...R, outlet]));
        for (const k of ['netSen', 'sstSen', 'serviceChargeSen', 'roundingSen', 'revenueSen', 'costSen', 'profitSen'] as const)
          eq(`${o} daily.${k}`, sum(core, (x) => x[k] ?? 0), e[k]);
        const dash = (await rpc<any>(w, w.owner, `bo_dashboard($1::date, $2::date, '00:00', '23:59', $3::uuid)`, [...R, outlet])).totals;
        eq(`${o} dash.billCount`, dash.billCount, e.bills);
        eq(`${o} dash.billNettSen`, dash.billNettSen, e.billTotalSen);
        for (const name of ['sales_by_item', 'sales_by_category']) {
          const rs = (await report(w, name, ...R, outlet)).rows as any[];
          eq(`${o} ${name}.netSen(before tax)`, sum(rs, (x) => x.netSen), e.revenueSen);
          if (rs[0]?.costSen !== undefined) eq(`${o} ${name}.cost`, sum(rs, (x) => x.costSen), e.costSen);
          if (rs[0]?.profitSen !== undefined) eq(`${o} ${name}.profit`, sum(rs, (x) => x.profitSen), e.profitSen);
          if (rs[0]?.sstSen !== undefined) eq(`${o} ${name}.sst(items)`, sum(rs, (x) => x.sstSen), e.sstSen - e.sstScSen);
        }
        for (const name of ['sales_by_hour', 'sales_by_daypart', 'sales_by_payment', 'sales_by_staff', 'sales_by_order_type', 'sales_by_outlet']) {
          const rs = (await report(w, name, ...R, outlet)).rows as any[];
          eq(`${o} ${name}.netSen`, sum(rs, (x) => x.netSen), e.netSen);
          if (rs[0]?.billTotalSen !== undefined) eq(`${o} ${name}.billTotal`, sum(rs, (x) => x.billTotalSen), e.billTotalSen);
          if (rs[0]?.bills !== undefined) eq(`${o} ${name}.bills`, sum(rs, (x) => x.bills), e.bills);
        }
        const tax = (await report(w, 'tax', ...R, outlet)).rows as any[];
        eq(`${o} tax.sst`, sum(tax, (x) => x.sstSen), e.sstSen);
        eq(`${o} tax.sstSc`, sum(tax, (x) => x.sstServiceChargeSen), e.sstScSen);
        eq(`${o} tax.sc`, sum(tax, (x) => x.serviceChargeSen), e.serviceChargeSen);
        eq(`${o} tax.sales`, sum(tax, (x) => x.taxedSalesSen + x.untaxedSalesSen), e.revenueSen);
        eq(`${o} tax.net`, sum(tax, (x) => x.netSen), e.netSen);
        const ref = await report(w, 'refunds', ...R, outlet);
        const all = m.refunds.filter((x) => x.d >= R[0] && x.d <= R[1] && (!outlet || x.outlet === outlet));
        eq(`${o} refunds.total`, ref.totals.amountSen, sum(all, (x) => x.total));
        eq(`${o} refunds.count`, ref.count, all.length);
        const disc = (await report(w, 'discounts', ...R, outlet)).rows as any[];
        eq(`${o} discounts`, sum(disc, (x) => x.discountSen), e.discountSen);
        // partitions: outlet A + B = all, and day-by-day = period
      }
      console.log(`seed ${seed}: ${m.sales.length} sales, ${m.refunds.length} refunds (${m.refunds.filter((x) => x.isVoid).length} voids), flagged sales ${flagged.length}`);
      expect(bad.slice(0, 25)).toEqual([]);
    });
  }
});
