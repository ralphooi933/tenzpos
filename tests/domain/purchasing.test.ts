import { describe, expect, it } from 'vitest';
import {
  canCancelOrder, canCloseShort, canEditOrder, canReceiveOrder, formatOrderQty, formatUnitCost, outstandingQty, parseOrderQty, parseUnitCost,
  poLabel, poLineTotalSen, suggestReorderQty,
} from '../../src/domain/purchasing';

describe('purchase order domain', () => {
  it('labels order numbers', () => {
    expect(poLabel(1)).toBe('PO-0001');
    expect(poLabel(42)).toBe('PO-0042');
    expect(poLabel(12345)).toBe('PO-12345');
  });

  it('works a line out as one amount rounded once', () => {
    expect(poLineTotalSen(3, 250, 'unit')).toBe(750);
    expect(poLineTotalSen(2500, 1250, 'kg')).toBe(3125);
    expect(poLineTotalSen(1250, 1250, 'kg')).toBe(1563); // 1562.5 rounds up
    expect(poLineTotalSen(250, 450, '100g')).toBe(1125);
    expect(poLineTotalSen(1, 450, '100g')).toBe(5); // 4.5 rounds up: never a per-gram figure rounded first
  });

  it('shows quantities and costs the way the shop reads them', () => {
    expect(formatOrderQty(12, 'unit')).toBe('12');
    expect(formatOrderQty(2500, 'kg')).toBe('2,500 g');
    expect(formatUnitCost(250, 'unit')).toBe('RM 2.50');
    expect(formatUnitCost(1250, 'kg')).toBe('RM 12.50/kg');
    expect(formatUnitCost(450, '100g')).toBe('RM 4.50/100g');
  });

  it('reads typed quantities: pieces, grams or kilos', () => {
    expect(parseOrderQty('12', 'unit')).toBe(12);
    expect(parseOrderQty('1.5', 'unit')).toBeNull();
    expect(parseOrderQty('0', 'unit')).toBeNull();
    expect(parseOrderQty('2.5kg', 'kg')).toBe(2500);
    expect(parseOrderQty('2500', 'kg')).toBe(2500);
    expect(parseOrderQty('250 g', '100g')).toBe(250);
    expect(parseOrderQty('99999999999', 'unit')).toBeNull();
    expect(parseUnitCost('12.5')).toBe(1250);
    expect(parseUnitCost('RM 0.80')).toBe(80);
    expect(parseUnitCost('abc')).toBeNull();
    expect(parseUnitCost('9999999')).toBeNull();
  });

  it('suggests a reorder quantity', () => {
    expect(suggestReorderQty(2, 10, 'unit')).toBe(18);
    expect(suggestReorderQty(0, 0, 'unit')).toBe(1);
    expect(suggestReorderQty(-3, 0, 'unit')).toBe(3); // oversold: at least what is owed
    expect(suggestReorderQty(500, 2000, 'kg')).toBe(3500);
    expect(suggestReorderQty(0, 0, 'kg')).toBe(1000);
    expect(suggestReorderQty(0, 0, '100g')).toBe(100);
  });

  it('knows what can still be done to an order', () => {
    expect(outstandingQty({ qtyOrdered: 10, qtyReceived: 4 })).toBe(6);
    expect(outstandingQty({ qtyOrdered: 10, qtyReceived: 12 })).toBe(0);
    expect(canEditOrder('draft')).toBe(true);
    expect(canEditOrder('sent')).toBe(false);
    expect(canReceiveOrder('sent')).toBe(true);
    expect(canReceiveOrder('partly_received')).toBe(true);
    expect(canReceiveOrder('draft')).toBe(false);
    expect(canCancelOrder('sent', 0)).toBe(true);
    expect(canCancelOrder('sent', 1)).toBe(false);
    expect(canCancelOrder('partly_received', 1)).toBe(false);
    expect(canCloseShort('partly_received')).toBe(true);
    expect(canCloseShort('sent')).toBe(false);
  });
});
