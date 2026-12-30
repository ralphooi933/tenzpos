// The shapes the daily report passes around. ReportSnapshot is exactly what the SQL function
// report_snapshot(date) returns (camelCase); every money field is integer sen.

export interface SummaryByMethod {
  salesSen: number;
  refundsSen: number;
}

export interface DaySummary {
  date: string;
  salesSen: number;
  salesCount: number;
  refundsSen: number;
  refundsCount: number;
  netSen: number;
  revenueSen: number;
  costSen: number;
  profitSen: number;
  sstSen: number;
  /** Absent in a snapshot from before service charges. */
  serviceChargeSen?: number;
  roundingSen: number;
  promotionDiscountSen: number;
  voucherDiscountSen: number;
  manualDiscountSen: number;
  /** One entry per payment type id of the shop (see ReportSnapshot.paymentTypes for the names). */
  byMethod: Record<string, SummaryByMethod>;
}

export interface TopItem {
  variantId: string;
  name: string;
  qty: number;
  netSen: number;
}

export interface SnapshotShift {
  id: string;
  openedAt: string;
  closedAt: string | null;
  openedBy: string;
  /** The tablet (absent from a snapshot made before it was recorded). */
  deviceId?: string;
  openingFloatSen: number;
  cashInSen: number;
  cashOutSen: number;
  expectedCashSen: number | null;
  countedCashSen: number | null;
}

export interface SaleLineRow {
  kind: 'sale' | 'refund';
  id: string;
  receiptNo: string;
  date: string;
  time: string;
  lineIndex: number;
  item: string;
  variant: string;
  qty: number;
  unitPriceSen: number;
  grossSen: number;
  discountSen: number;
  discountReason: string | null;
  netSen: number;
  sstSen: number;
  costSen: number;
  status: string;
}

export interface PaymentRow {
  kind: 'sale' | 'refund';
  id: string;
  receiptNo: string;
  date: string;
  time: string;
  method: string;
  /** The payment type's name at report time (absent in a snapshot from before payment types). */
  methodName?: string;
  subtotalSen: number;
  discountSen: number;
  sstSen: number;
  serviceChargeSen?: number;
  roundingSen: number;
  totalSen: number;
  staff: string;
  reason: string | null;
  status: string;
}

export interface StockMovementRow {
  id: string;
  date: string;
  time: string;
  item: string;
  type: string;
  qty: number;
  unitCostSen: number | null;
  costSen: number | null;
  supplier: string | null;
  reason: string | null;
  staff: string;
  refId: string | null;
}

export interface ReportSnapshot {
  date: string;
  generatedAt: string;
  business: { name: string; sstEnabled: boolean };
  /** The shop's payment types, in display order (absent in a snapshot from before payment types). */
  paymentTypes?: Array<{ id: string; name: string; kind: string }>;
  summary: DaySummary;
  /** Each outlet's own day figures; present only when the shop has more than one outlet. */
  outlets?: Array<{ id: string; name: string; isDefault: boolean; summary: DaySummary }>;
  topItems: TopItem[];
  manualDiscounts: Array<{ receiptNo: string; sen: number; reasons: string[] }>;
  preorders: { takenCount: number; takenSen: number; collectedCount: number; cancelledCount: number };
  shifts: SnapshotShift[];
  openShift: boolean;
  /** Reservation deposits of the day; absent when none moved or is held. */
  deposits?: { takenSen: number; appliedSen: number; refundedSen: number; forfeitedSen: number; heldSen: number };
  stock: {
    wastage: Array<{ item: string; qty: number; costSen: number; reason: string | null }>;
    markdowns: Array<{ item: string; qty: number }>;
    stockIns: Array<{ item: string; type: string; qty: number; costSen: number }>;
    low: Array<{ item: string; available: number; threshold: number }>;
    negative: Array<{ item: string; onHand: number }>;
  };
  devices: Array<{ deviceId: string; reportedAt: string; pendingActions: number; problems: number }>;
  detail: {
    saleLines: SaleLineRow[];
    payments: PaymentRow[];
    stockMovements: StockMovementRow[];
  };
}

export interface ReportModel {
  date: string; // YYYY-MM-DD, MYT
  title: string; // "Daily report - Fri 27 Nov 2026"
  businessName: string;
  kpis: Array<{ label: string; value: string }>; // formatted
  sections: Array<{ heading: string; rows: Array<{ label: string; value: string }>; note?: string }>;
  /** One formatted line per shift: the email shows these as a small table. */
  shifts: ShiftLine[];
  warnings: string[]; // each a full sentence
  syncNote: string | null; // "Data last synced at 20:42, 27 Nov 2026 (MYT)" when stale
  delivery: 'sent' | 'incomplete';
}

export interface ShiftLine {
  name: string; // who opened it
  opened: string; // HH:MM, MYT
  closed: string; // HH:MM, or "Open"
  float: string;
  cashIn: string;
  cashOut: string;
  expected: string; // "n/a" when not known
  counted: string; // "Still open" or "n/a" when there is no count
  difference: string; // "n/a" when there is no count
}
