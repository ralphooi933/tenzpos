import { formatRM, type Sen } from './money';
import type { SoldBy } from './types';
import { formatStockQty, isWeighed, parseWeightInput } from './weight';

/*
 * Stock transfers between outlets and stock-takes, as the back office shows them. The server works every figure out again;
 * these helpers give the same figures for a preview and name the documents. Quantities are in stock base units: pieces, or
 * grams for a weighed variant.
 */

export const TRANSFER_STATUSES = ['draft', 'sent', 'received', 'cancelled'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_STATUS_LABELS: Record<TransferStatus, string> = {
  draft: 'Draft',
  sent: 'In transit',
  received: 'Received',
  cancelled: 'Cancelled',
};

export const STOCKTAKE_STATUSES = ['draft', 'posted', 'cancelled'] as const;
export type StocktakeStatus = (typeof STOCKTAKE_STATUSES)[number];

export const STOCKTAKE_STATUS_LABELS: Record<StocktakeStatus, string> = {
  draft: 'Counting',
  posted: 'Posted',
  cancelled: 'Cancelled',
};

/** The most pieces (or grams) one line may hold, as the server checks it. */
export const MAX_TRANSFER_QTY = 10_000_000;

const pad = (n: number): string => String(n).padStart(4, '0');
/** "TR-0001": the number padded to four digits (it grows past 9999). */
export const transferLabel = (no: number): string => `TR-${pad(no)}`;
/** "ST-0001". */
export const stocktakeLabel = (no: number): string => `ST-${pad(no)}`;

export const canEditTransfer = (s: TransferStatus): boolean => s === 'draft';
export const canSendTransfer = (s: TransferStatus): boolean => s === 'draft';
export const canReceiveTransfer = (s: TransferStatus): boolean => s === 'sent';
export const canCancelTransfer = (s: TransferStatus): boolean => s === 'draft' || s === 'sent';
export const canCountStocktake = (s: StocktakeStatus): boolean => s === 'draft';

/** What was typed as a transfer quantity: whole pieces, or for a weighed variant grams ("2500", "2500g") or kilos ("2.5kg"). Null when not valid. */
export function parseTransferQty(text: string, soldBy: SoldBy): number | null {
  const n = isWeighed({ soldBy }) ? parseWeightInput(text) : /^\s*\d+\s*$/.test(text) ? Number(text.trim()) : null;
  return n !== null && Number.isSafeInteger(n) && n >= 1 && n <= MAX_TRANSFER_QTY ? n : null;
}

/** What was typed as a received quantity: like a transfer quantity, but zero is allowed (nothing arrived). */
export function parseReceivedQty(text: string, soldBy: SoldBy): number | null {
  if (/^\s*0+\s*(g|kg)?\s*$/i.test(text)) return 0;
  return parseTransferQty(text, soldBy);
}

/** What was typed as a count: zero is a real count (nothing on the shelf). Null for an empty box or something that is not a quantity. */
export function parseCountQty(text: string, soldBy: SoldBy): number | null {
  if (text.trim() === '') return null;
  const n = isWeighed({ soldBy }) ? (/^\s*0+(\.0*)?\s*(g|kg)?\s*$/i.test(text) ? 0 : parseWeightInput(text)) : /^\s*\d+\s*$/.test(text) ? Number(text.trim()) : null;
  return n !== null && Number.isSafeInteger(n) && n >= 0 && n <= MAX_TRANSFER_QTY ? n : null;
}

export const formatTransferQty = (qty: number, soldBy: SoldBy): string => formatStockQty(qty, soldBy);

/** "+3", "-2" or "0" for a variance in pieces; grams for a weighed variant. */
export function formatVariance(qty: number, soldBy: SoldBy): string {
  if (qty === 0) return '0';
  return `${qty > 0 ? '+' : '-'}${formatStockQty(Math.abs(qty), soldBy)}`;
}

/** "+RM 1.00", "-RM 4.00" or "RM 0.00" for a variance valued in sen. */
export function formatVarianceSen(sen: Sen): string {
  if (sen === 0) return formatRM(0);
  return `${sen > 0 ? '+' : '-'}${formatRM(Math.abs(sen))}`;
}
