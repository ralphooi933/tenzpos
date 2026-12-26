import { beforeEach, describe, expect, it, vi } from 'vitest';

const pdf = vi.hoisted(() => ({ texts: [] as string[], tables: [] as Array<{ head: string[][]; body: string[][] }>, pages: 0 }));
vi.mock('jspdf', () => ({
  jsPDF: class {
    setFontSize() {}
    text(t: string) {
      pdf.texts.push(t);
    }
    addPage() {
      pdf.pages += 1;
    }
    output() {
      return new Uint8Array([37, 80, 68, 70]).buffer;
    }
  },
}));
vi.mock('jspdf-autotable', () => ({
  autoTable: (_doc: unknown, o: { head: string[][]; body: string[][] }) => {
    pdf.tables.push({ head: o.head, body: o.body });
  },
}));

import {
  METRICS, metricDef, metricsFor, changePct, parseMetrics, slices,
} from '../../../src/backoffice/services/dashboardMetrics';
import {
  buildMetricPdf, buildMetricWorkbook, buildTables, generatedAtText, metricFileName, type ExportContext,
} from '../../../src/backoffice/services/dashboardExport';
import { groupPickups, skuName } from '../../../src/backoffice/services/dashboard';
import type { PreorderRow } from '../../../src/backoffice/services/preorders';

const raw = (nett: number, bills: number, extra: Record<string, unknown> = {}) => ({
  billCount: bills, billNettSen: nett, itemCount: bills * 2, discountSen: 100, sstSen: 60, voidCount: 1, refundsSen: 450, refundCount: 1,
  unpaidCount: 2, unpaidSen: 2000, ...extra,
});

const current = parseMetrics({
  totals: raw(1400, 2),
  byDay: [{ date: '2026-12-03', ...raw(1400, 2) }],
  byHour: [{ hour: 9, ...raw(950, 1) }, { hour: 13, ...raw(450, 1) }],
  byMethod: [{ method: 'card', ...raw(450, 1) }, { method: 'cash', ...raw(950, 1) }],
  byItem: [{ variantId: 'v1', name: 'Loaf Whole', qty: 3, netSen: 1350 }],
  byCategory: [{ id: 'c1', name: 'Bread', qty: 3, netSen: 1350 }],
  byDiscount: [{ key: 'manual', name: 'Manual discount', discountSen: 30, count: 1 }],
});
const previous = parseMetrics({
  totals: raw(1000, 4),
  byDay: [{ date: '2026-12-02', ...raw(1000, 4) }],
  byHour: [{ hour: 9, ...raw(1000, 4) }],
  byMethod: [],
});

const ctx: ExportContext = {
  shopName: 'Kedai Contoh',
  range: { from: '2026-12-03', to: '2026-12-03' },
  compare: { from: '2026-12-02', to: '2026-12-02' },
  window: { from: '00:00', to: '23:59' },
  current,
  previous,
  generatedAt: new Date('2026-12-03T06:05:00Z'), // 14:05 MYT
};

describe('metrics maths', () => {
  it('works the change on the previous period', () => {
    expect(changePct(1400, 1000)).toBe(40);
    expect(changePct(500, 1000)).toBe(-50);
    expect(changePct(1, 3)).toBe(-66.7);
    expect(changePct(0, 0)).toBe(0);
    expect(changePct(5, 0)).toBeNull();
  });

  it('defines the nine cards, the average as nett over bills', () => {
    expect(METRICS.map((m) => m.label)).toEqual([
      'Bill count', 'Bill nett', 'Item count', 'Discount', 'SST', 'Average bill', 'Void bill count', 'Refunds', 'Unpaid pre-orders',
    ]);
    const avg = METRICS.find((m) => m.key === 'avgBill')!;
    expect(avg.value(current.totals)).toBe(700);
    expect(avg.value(parseMetrics({}).totals)).toBe(0);
  });

  it('parses nothing and nonsense to zeros', () => {
    expect(parseMetrics(null).totals.billNettSen).toBe(0);
    expect(parseMetrics({ totals: { billCount: 'x' } }).totals.billCount).toBe(0);
  });

  it('slices one day by 24 hours and a range by day, zeros filled', () => {
    const one = slices({ from: '2026-12-03', to: '2026-12-03' }, current);
    expect(one.by).toBe('hour');
    expect(one.slices).toHaveLength(24);
    expect(one.slices[9]!.bucket.billNettSen).toBe(950);
    expect(one.slices[10]!.bucket.billNettSen).toBe(0);
    const many = slices({ from: '2026-12-01', to: '2026-12-03' }, current);
    expect(many.by).toBe('day');
    expect(many.slices.map((s) => s.bucket.billNettSen)).toEqual([0, 0, 1400]);
  });
});

describe('export builders', () => {
  it('builds the by-hour table with the previous period and change, and a total', () => {
    const [byTime, byMethod] = buildTables('billNett', ctx);
    expect(byTime!.title).toBe('By hour');
    expect(byTime!.columns.map((c) => c.header)).toEqual(['Hour', 'Bill nett', 'Previous period', 'Change']);
    expect(byTime!.rows[9]).toEqual(['09:00–09:59', 950, 1000, -5]);
    expect(byTime!.rows.at(-1)).toEqual(['Total', 1400, 1000, 40]);
    expect(byMethod!.rows).toEqual([['Card', 450], ['Cash', 950], ['Total', 1400]]);
  });

  it('goes by day for a range and drops the comparison columns when it is off', () => {
    const c: ExportContext = { ...ctx, range: { from: '2026-12-02', to: '2026-12-03' }, compare: null, previous: null };
    const [t] = buildTables('billCount', c);
    expect(t!.title).toBe('By day');
    expect(t!.columns.map((x) => x.header)).toEqual(['Date', 'Bill count']);
    expect(t!.rows[1]).toEqual(['03/12/2026', 2]);
  });

  it('adds item, category and discount tables where they apply, and the value for unpaid', () => {
    expect(buildTables('itemCount', ctx).map((t) => t.title)).toEqual(['By hour', 'By payment method', 'By item', 'By category']);
    expect(buildTables('discount', ctx).at(-1)!.rows).toEqual([['Manual discount', 1, 30]]);
    const unpaid = buildTables('unpaid', ctx);
    expect(unpaid.map((t) => t.title)).toEqual(['By hour']);
    expect(unpaid[0]!.columns[2]!.header).toBe('Value');
  });

  it('names files like bill-nett_03-12-2026_03-12-2026.xlsx and stamps dd/mm/yyyy HH:MM', () => {
    expect(metricFileName('bill-nett', ctx.range, 'xlsx')).toBe('bill-nett_03-12-2026_03-12-2026.xlsx');
    expect(metricFileName('dashboard', { from: '2026-11-01', to: '2026-11-30' }, 'pdf')).toBe('dashboard_01-11-2026_30-11-2026.pdf');
    expect(generatedAtText(ctx.generatedAt)).toBe('03/12/2026 14:05');
  });

  it('writes one sheet per metric into a real workbook', async () => {
    const bytes = await buildMetricWorkbook(['billNett', 'discount'], ctx);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Bill nett', 'Discount']);
    const ws = wb.getWorksheet('Bill nett')!;
    const flat = ws.getSheetValues().flat().map(String);
    expect(flat).toContain('Kedai Contoh');
    expect(flat).toContain('03/12/2026 – 03/12/2026');
    expect(flat).toContain('02/12/2026 – 02/12/2026');
    expect(flat).toContain('Total');
    expect(flat).toContain('14');
  });
});

describe('workbook injection', () => {
  it('neutralises a shop or item name that starts like a formula', async () => {
    const bytes = await buildMetricWorkbook(['billNett'], { ...ctx, shopName: '=cmd()' });
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    const strings: string[] = [];
    for (const ws of wb.worksheets) ws.eachRow((row) => row.eachCell((c) => { if (typeof c.value === 'string') strings.push(c.value); }));
    expect(strings).toContain("'=cmd()");
    expect(strings.filter((v) => /^[=+\-@\t\r]/.test(v))).toEqual([]);
  });
});

describe('pdf', () => {
  beforeEach(() => {
    pdf.texts.length = 0;
    pdf.tables.length = 0;
    pdf.pages = 0;
  });

  it('puts shop, metric, periods, window, tables and the generated stamp in the document', async () => {
    const bytes = await buildMetricPdf(['billNett'], ctx);
    expect(bytes.length).toBeGreaterThan(0);
    const all = pdf.texts.join('\n');
    expect(all).toContain('Kedai Contoh');
    expect(all).toContain('Bill nett');
    expect(all).toContain('Period: 03/12/2026 – 03/12/2026');
    expect(all).toContain('Compared to: 02/12/2026 – 02/12/2026');
    expect(all).toContain('Time window: 12:00AM–11:59PM (whole day)');
    expect(all).toContain('Generated 03/12/2026 14:05');
    expect(pdf.tables[0]!.head[0]).toEqual(['Hour', 'Bill nett', 'Previous period', 'Change']);
    expect(pdf.tables[0]!.body.at(-1)).toEqual(['Total', 'RM 14.00', 'RM 10.00', '+40%']);
  });

  it('adds a page per extra metric for the all-in-one file', async () => {
    await buildMetricPdf(METRICS.map((m) => m.key), ctx);
    expect(pdf.pages).toBe(8);
  });
});

describe('pickups', () => {
  const po = (id: string, at: string, lines: PreorderRow['lines']): PreorderRow =>
    ({ id, customerName: id, phone: '', pickupAt: at, notes: '', status: 'open', lines, saleId: 's', dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null, version: 1, deviceId: 'T1', createdAt: at, updatedAt: at });

  it('names a SKU with its variant only when the variant says something', () => {
    expect(skuName({ itemName: 'Tausa Bun', variantName: 'Regular' })).toBe('Tausa Bun');
    expect(skuName({ itemName: 'Muffin', variantName: 'Chocolate' })).toBe('Muffin (Chocolate)');
  });

  it('groups by MYT day with a per-SKU total, biggest first', () => {
    const days = groupPickups([
      po('b', '2026-12-04T02:00:00Z', [{ variantId: 'v', qty: 1, itemName: 'Muffin', variantName: 'Chocolate' }]),
      po('a', '2026-12-03T23:30:00Z', [{ variantId: 'v', qty: 2, itemName: 'Tausa Bun', variantName: 'Regular' }, { variantId: 'm', qty: 1, itemName: 'Muffin', variantName: 'Chocolate' }]),
      po('c', '2026-12-04T03:00:00Z', [{ variantId: 'm', qty: 3, itemName: 'Muffin', variantName: 'Chocolate' }]),
    ]);
    // 23:30Z on the 3rd is 07:30 on the 4th in Malaysia: all three are one day.
    expect(days).toHaveLength(1);
    expect(days[0]!.date).toBe('2026-12-04');
    expect(days[0]!.orders.map((o) => o.id)).toEqual(['a', 'b', 'c']);
    expect(days[0]!.totals).toEqual([{ name: 'Muffin (Chocolate)', qty: 5 }, { name: 'Tausa Bun', qty: 2 }]);
  });
});

describe('the service charge figure', () => {
  it('appears only when a period has a charge', () => {
    const none = parseMetrics({ totals: {} }).totals;
    const some = parseMetrics({ totals: { serviceChargeSen: 135 } }).totals;
    expect(metricsFor(none, null)).toEqual(METRICS);
    expect(metricsFor(none, some).map((m) => m.key)).toContain('serviceCharge');
    expect(metricDef('serviceCharge').value(some)).toBe(135);
  });
});
