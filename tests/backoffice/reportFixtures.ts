import type { PGlite } from '@electric-sql/pglite';

/*
 * Sales and refunds written straight into the server tables, for the dashboard and report tests.
 * Totals default to what the lines add up to, so a test names only what it is about.
 */

let seq = 0;
/** Restarts the receipt numbers (call in beforeEach). */
export function resetFixtureSeq(): void {
  seq = 0;
}

export interface SeedLine {
  qty?: number;
  netSen?: number;
  costSen?: number;
  sstSen?: number;
  variantId?: string;
  itemName?: string;
  variantName?: string;
}

export interface SeedSale {
  id: string;
  at: string;
  lines?: SeedLine[];
  method?: 'cash' | 'duitnow' | 'tng' | 'card';
  status?: 'completed' | 'voided';
  roundingSen?: number;
  promotionDiscountSen?: number;
  voucherDiscountSen?: number;
  manualDiscountSen?: number;
  totalSen?: number;
  receiptNo?: string;
  voucherCode?: string;
  shiftId?: string;
  source?: 'counter' | 'preorder';
  staffId?: string;
}

export async function seedSale(db: PGlite, s: SeedSale): Promise<void> {
  seq += 1;
  const lines = s.lines ?? [{}];
  const net = lines.reduce((a, l) => a + (l.netSen ?? 450), 0);
  const sst = lines.reduce((a, l) => a + (l.sstSen ?? 0), 0);
  const rounding = s.roundingSen ?? 0;
  const total = s.totalSen ?? net + sst + rounding;
  await db.query(
    `insert into sales (id, device_id, request_id, receipt_no, shift_id, staff_id, created_at, source, payment_method,
       subtotal_sen, promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen,
       total_before_rounding_sen, rounding_adjustment_sen, total_sen, voucher_status, status)
     values ($1, 'T1', $2, $3, $15, $16, $4, $17, $5, $6, $7, $8, $9, $10, $11, $12, $13, $18, $14)`,
    [
      s.id, `req-${s.id}`, s.receiptNo ?? `T1-${String(seq).padStart(6, '0')}`, s.at, s.method ?? 'cash', net,
      s.promotionDiscountSen ?? 0, s.voucherDiscountSen ?? 0, s.manualDiscountSen ?? 0, sst,
      net + sst, rounding, total, s.status ?? 'completed',
      s.shiftId ?? null, s.staffId ?? 'stf1', s.source ?? 'counter', s.voucherCode ? 'confirmed' : 'none',
    ],
  );
  if (s.voucherCode) await db.query(`update sales set voucher_code = $2 where id = $1`, [s.id, s.voucherCode]);
  for (const [i, l] of lines.entries()) {
    const qty = l.qty ?? 1;
    const lineNet = l.netSen ?? 450;
    await db.query(
      `insert into sale_lines (id, device_id, sale_id, line_index, item_name, variant_name, line_id, variant_id, qty,
         unit_price_sen, unit_cost_sen, gross_sen, promotion_discount_sen, manual_discount_sen, cart_discount_sen,
         net_sen, sst_rate_bp, sst_sen)
       values ($1, 'T1', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, 0, 0, $11, 0, $12)`,
      [
        `${s.id}-l${i}`, s.id, i, l.itemName ?? 'Loaf', l.variantName ?? 'Whole', `ln${i}`, l.variantId ?? 'v1', qty,
        Math.round(lineNet / qty), l.costSen ?? 200, lineNet, l.sstSen ?? 0,
      ],
    );
  }
}

export interface SeedRefund {
  id: string;
  saleId: string;
  at: string;
  lines: Array<{ lineIndex?: number; qty: number; netSen: number; costSen: number; sstSen?: number }>;
  method?: 'cash' | 'duitnow' | 'tng' | 'card';
  isVoid?: boolean;
  roundingSen?: number;
  approvedBy?: string;
  shiftId?: string;
  reason?: string;
}

export async function seedRefund(db: PGlite, r: SeedRefund): Promise<void> {
  const net = r.lines.reduce((a, l) => a + l.netSen, 0);
  const sst = r.lines.reduce((a, l) => a + (l.sstSen ?? 0), 0);
  const rounding = r.roundingSen ?? 0;
  await db.query(
    `insert into refunds (id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method, is_void,
       total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at)
     values ($1, 'T1', $2, $3, $11, 'stf1', $4, $12, $5, $6, $7, $8, $9, $10)`,
    [r.id, `req-${r.id}`, r.saleId, r.approvedBy ?? 'own1', r.method ?? 'cash', r.isVoid ?? false, net + sst, rounding, net + sst + rounding, r.at, r.shiftId ?? null, r.reason ?? 'test'],
  );
  for (const l of r.lines) {
    await db.query(
      `insert into refund_lines (refund_id, device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock)
       values ($1, 'T1', $2, $3, $4, $5, $6, true)`,
      [r.id, `${r.saleId}-l${l.lineIndex ?? 0}`, l.qty, l.netSen, l.sstSen ?? 0, l.costSen],
    );
  }
}
