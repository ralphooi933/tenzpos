import type { ReportSnapshot } from '../../supabase/functions/_shared/report/types.ts';

/** 21:30 MYT on the fixtures' day. */
export const NOW = new Date('2026-11-27T13:30:00Z');

const zeroMethod = { salesSen: 0, refundsSen: 0 };

export const emptyDay: ReportSnapshot = {
  date: '2026-11-27',
  generatedAt: '2026-11-27T13:30:00.000Z',
  business: { name: 'Test Bakery', sstEnabled: false },
  summary: {
    date: '2026-11-27', salesSen: 0, salesCount: 0, refundsSen: 0, refundsCount: 0, netSen: 0, revenueSen: 0,
    costSen: 0, profitSen: 0, sstSen: 0, roundingSen: 0, promotionDiscountSen: 0, voucherDiscountSen: 0,
    manualDiscountSen: 0,
    byMethod: { cash: zeroMethod, duitnow: zeroMethod, tng: zeroMethod, card: zeroMethod },
  },
  topItems: [],
  manualDiscounts: [],
  preorders: { takenCount: 0, takenSen: 0, collectedCount: 0, cancelledCount: 0 },
  shifts: [],
  openShift: false,
  stock: { wastage: [], markdowns: [], stockIns: [], low: [], negative: [] },
  devices: [],
  detail: { saleLines: [], payments: [], stockMovements: [] },
};

export const fullDay: ReportSnapshot = {
  date: '2026-11-27',
  generatedAt: '2026-11-27T13:30:00.000Z',
  business: { name: 'Test Bakery', sstEnabled: true },
  summary: {
    date: '2026-11-27', salesSen: 123456, salesCount: 40, refundsSen: 2000, refundsCount: 2, netSen: 121456,
    revenueSen: 118000, costSen: 68000, profitSen: 50000, sstSen: 1000, roundingSen: -5,
    promotionDiscountSen: 1500, voucherDiscountSen: 500, manualDiscountSen: 300,
    byMethod: {
      cash: { salesSen: 80000, refundsSen: 2000 },
      duitnow: { salesSen: 20000, refundsSen: 0 },
      tng: { salesSen: 13456, refundsSen: 0 },
      card: { salesSen: 10000, refundsSen: 0 },
    },
  },
  topItems: [
    { variantId: 'v1', name: 'Loaf - Whole', qty: 30, netSen: 13500 },
    { variantId: 'v2', name: 'Bun - Red', qty: 22, netSen: 6600 },
  ],
  manualDiscounts: [
    { receiptNo: 'T1-000012', sen: 100, reasons: ['staff treat'] },
    { receiptNo: 'T1-000020', sen: 200, reasons: ['damaged box', 'regular customer'] },
  ],
  preorders: { takenCount: 3, takenSen: 15000, collectedCount: 2, cancelledCount: 1 },
  shifts: [
    { id: 'sh1', openedAt: '2026-11-27T00:00:00.000Z', closedAt: '2026-11-27T07:00:00.000Z', openedBy: 'Aina',
      openingFloatSen: 10000, cashInSen: 0, cashOutSen: 500, expectedCashSen: 9500, countedCashSen: 10000 },
    { id: 'sh2', openedAt: '2026-11-27T07:00:00.000Z', closedAt: '2026-11-27T13:00:00.000Z', openedBy: 'Budi',
      openingFloatSen: 10000, cashInSen: 0, cashOutSen: 0, expectedCashSen: 20000, countedCashSen: 20000 },
  ],
  openShift: false,
  stock: {
    wastage: [{ item: 'Loaf - Whole', qty: 3, costSen: 600, reason: 'dropped' }],
    markdowns: [{ item: 'Bun - Red', qty: 4 }],
    stockIns: [{ item: 'Loaf - Whole', type: 'supplier_in', qty: 20, costSen: 3000 }],
    low: [{ item: 'Bun - Red', available: 2, threshold: 5 }],
    negative: [{ item: 'Roll - Plain', onHand: -3 }],
  },
  devices: [{ deviceId: 'T1', reportedAt: '2026-11-27T13:20:00.000Z', pendingActions: 0, problems: 0 }],
  detail: {
    saleLines: [
      { kind: 'sale', id: 's1', receiptNo: 'T1-000001', date: '2026-11-27', time: '09:15:00', lineIndex: 0,
        item: 'Loaf', variant: 'Whole', qty: 2, unitPriceSen: 450, grossSen: 900, discountSen: 0, discountReason: null,
        netSen: 900, sstSen: 0, costSen: 400, status: 'completed' },
      { kind: 'refund', id: 'r1', receiptNo: 'T1-000001', date: '2026-11-27', time: '10:00:00', lineIndex: 0,
        item: 'Loaf', variant: 'Whole', qty: -1, unitPriceSen: 450, grossSen: 0, discountSen: 0, discountReason: null,
        netSen: -450, sstSen: 0, costSen: -200, status: 'refund' },
    ],
    payments: [
      { kind: 'sale', id: 's1', receiptNo: 'T1-000001', date: '2026-11-27', time: '09:15:00', method: 'cash',
        subtotalSen: 900, discountSen: 0, sstSen: 0, roundingSen: 0, totalSen: 900, staff: 'Aina', reason: null,
        status: 'completed' },
      { kind: 'refund', id: 'r1', receiptNo: 'T1-000001', date: '2026-11-27', time: '10:00:00', method: 'cash',
        subtotalSen: -450, discountSen: 0, sstSen: 0, roundingSen: 0, totalSen: -450, staff: 'Aina', reason: 'wrong item',
        status: 'refund' },
    ],
    stockMovements: [
      { id: 'm1', date: '2026-11-27', time: '08:00:00', item: 'Loaf - Whole', type: 'supplier_in', qty: 20,
        unitCostSen: 150, costSen: 3000, supplier: 'Flour Co', reason: null, staff: 'Aina', refId: null },
    ],
  },
};

/** An open shift, a tablet with pending actions, a tablet with a problem, and a sync gone stale. */
export const warningsDay: ReportSnapshot = {
  ...fullDay,
  shifts: [
    { id: 'sh3', openedAt: '2026-11-27T00:00:00.000Z', closedAt: null, openedBy: 'Aina', openingFloatSen: 10000,
      cashInSen: 0, cashOutSen: 0, expectedCashSen: null, countedCashSen: null },
  ],
  openShift: true,
  devices: [
    { deviceId: 'T1', reportedAt: '2026-11-27T12:00:00.000Z', pendingActions: 3, problems: 0 },
    { deviceId: 'T2', reportedAt: '2026-11-27T12:00:00.000Z', pendingActions: 0, problems: 1 },
  ],
};

/** Staff-typed text that would break markup, spreadsheets or layout if it were not escaped. */
export const hostileDay: ReportSnapshot = {
  ...fullDay,
  business: { name: 'Bakes & <Co> "Best"', sstEnabled: false },
  topItems: [{ variantId: 'v9', name: '<img src=x onerror=alert(1)> Bun', qty: 5, netSen: 1500 }],
  manualDiscounts: [{ receiptNo: 'T1-000030', sen: 100, reasons: ['"><script>alert(1)</script>'] }],
  shifts: [
    { id: 'sh9', openedAt: '2026-11-27T00:00:00.000Z', closedAt: '2026-11-27T07:00:00.000Z',
      openedBy: '=HYPERLINK("http://x","y")', openingFloatSen: 10000, cashInSen: 0, cashOutSen: 0,
      expectedCashSen: 10000, countedCashSen: 10000 },
  ],
  stock: {
    wastage: [{ item: '<img src=x onerror=alert(1)> Bun', qty: 1, costSen: 100, reason: '"><script>alert(1)</script>' }],
    markdowns: [],
    stockIns: [{ item: 'Flour - A & B', type: 'supplier_in', qty: 5, costSen: 500 }],
    low: [],
    negative: [],
  },
  detail: {
    saleLines: [
      { ...fullDay.detail.saleLines[0]!, item: '<img src=x onerror=alert(1)> Bun', discountReason: 'x'.repeat(5000) },
    ],
    payments: [{ ...fullDay.detail.payments[0]!, staff: '=HYPERLINK("http://x","y")' }],
    stockMovements: [
      { ...fullDay.detail.stockMovements[0]!, supplier: 'A & B', reason: '"><script>alert(1)</script>',
        staff: '=HYPERLINK("http://x","y")' },
    ],
  },
};
