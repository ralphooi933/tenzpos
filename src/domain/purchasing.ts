import { formatRM, parseRM, type Sen } from './money';
import type { SoldBy } from './types';
import { formatRate, formatStockQty, gramsPerPriceUnit, isWeighed, movementCostSen, parseWeightInput } from './weight';

/*
 * Purchase orders, as the back office shows them. The server works every amount out again (integer sen, rounded once per line);
 * these helpers give the same figures for a preview while someone types. A line's quantity is in stock base units: pieces, or
 * grams for a weighed variant. Its cost is per piece, or per kg / per 100 g for a weighed variant (the variant's own cost figure).
 */

export const PO_STATUSES = ['draft', 'sent', 'partly_received', 'received', 'cancelled'] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const PO_STATUS_LABELS: Record<PoStatus, string> = {
  draft: 'Draft',
  sent: 'Sent',
  partly_received: 'Partly received',
  received: 'Received',
  cancelled: 'Cancelled',
};

/** The most pieces (or grams) one line may hold, and the dearest unit cost (RM1,000,000), as the server checks them. */
export const MAX_PO_QTY = 10_000_000;
export const MAX_PO_COST_SEN = 100_000_000;

/** "PO-0001": the number padded to four digits (it grows past 9999). */
export function poLabel(poNo: number): string {
  return `PO-${String(poNo).padStart(4, '0')}`;
}

/** A line's total in sen: quantity x cost as one amount, rounded half up once. */
export function poLineTotalSen(qty: number, unitCostSen: Sen, soldBy: SoldBy): Sen {
  return movementCostSen(qty, unitCostSen, soldBy);
}

/** "12" for pieces, "2,500 g" for a weighed variant. */
export const formatOrderQty = (qty: number, soldBy: SoldBy): string => formatStockQty(qty, soldBy);

/** "RM 2.50" for pieces, "RM 12.50/kg" or "RM 4.50/100g" for a weighed variant. */
export function formatUnitCost(unitCostSen: Sen, soldBy: SoldBy): string {
  return isWeighed({ soldBy }) ? formatRate(unitCostSen, soldBy) : formatRM(unitCostSen);
}

/** The label of the quantity box: pieces, or kg / g for a weighed variant. */
export function qtyHint(soldBy: SoldBy): string {
  return isWeighed({ soldBy }) ? 'grams, or kg like 2.5kg' : 'pieces';
}

/** What was typed as a quantity: whole pieces, or for a weighed variant grams ("2500", "2500g") or kilos ("2.5kg"). Null when not valid. */
export function parseOrderQty(text: string, soldBy: SoldBy): number | null {
  const n = isWeighed({ soldBy }) ? parseWeightInput(text) : /^\s*\d+\s*$/.test(text) ? Number(text.trim()) : null;
  return n !== null && Number.isSafeInteger(n) && n >= 1 && n <= MAX_PO_QTY ? n : null;
}

/** What was typed as a cost in RM ("12.5", "RM 12.50"): sen, or null when not valid or beyond the limit. */
export function parseUnitCost(text: string): Sen | null {
  const sen = parseRM(text);
  return sen !== null && sen <= MAX_PO_COST_SEN ? sen : null;
}

/** The quantity still expected on a line (never negative). */
export const outstandingQty = (l: { qtyOrdered: number; qtyReceived: number }): number => Math.max(l.qtyOrdered - l.qtyReceived, 0);

/**
 * How many to order for a low-stock item: enough to be back at twice its low-stock level (at least one piece, or one kg / 100 g
 * for a weighed variant). `available` is what the shop has, less what pre-orders reserve.
 */
export function suggestReorderQty(available: number, lowStockLevel: number, soldBy: SoldBy): number {
  const least = isWeighed({ soldBy }) ? gramsPerPriceUnit(soldBy) : 1;
  return Math.max(lowStockLevel * 2 - available, least);
}

/** Can the order still be edited, sent, received or cancelled? */
export const canEditOrder = (status: PoStatus): boolean => status === 'draft';
export const canReceiveOrder = (status: PoStatus): boolean => status === 'sent' || status === 'partly_received';
export const canCancelOrder = (status: PoStatus, receipts: number): boolean => (status === 'draft' || status === 'sent') && receipts === 0;
export const canCloseShort = (status: PoStatus): boolean => status === 'partly_received';
