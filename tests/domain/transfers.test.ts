import { describe, expect, it } from 'vitest';
import { formatVariance, formatVarianceSen, parseCountQty, parseReceivedQty, parseTransferQty, stocktakeLabel, transferLabel } from '../../src/domain/transfers';

describe('transfer and stock-take helpers', () => {
  it('labels documents', () => {
    expect([transferLabel(1), transferLabel(12345), stocktakeLabel(7)]).toEqual(['TR-0001', 'TR-12345', 'ST-0007']);
  });
  it('quantities: a transfer needs one or more, a receipt may be zero, a count may be zero but not empty', () => {
    expect([parseTransferQty('0', 'unit'), parseTransferQty('3', 'unit'), parseTransferQty('2.5kg', 'kg'), parseTransferQty('1.5', 'unit')]).toEqual([null, 3, 2500, null]);
    expect([parseReceivedQty('0', 'unit'), parseReceivedQty('5', 'unit'), parseReceivedQty('x', 'unit')]).toEqual([0, 5, null]);
    expect([parseCountQty('', 'unit'), parseCountQty('0', 'unit'), parseCountQty('12', 'unit'), parseCountQty('-1', 'unit'), parseCountQty('0g', 'kg'), parseCountQty('750', 'kg')]).toEqual([null, 0, 12, null, 0, 750]);
  });
  it('formats a variance with a sign', () => {
    expect([formatVariance(0, 'unit'), formatVariance(3, 'unit'), formatVariance(-2, 'unit')]).toEqual(['0', '+3', '-2']);
    expect([formatVarianceSen(0), formatVarianceSen(300), formatVarianceSen(-400)]).toEqual(['RM 0.00', '+RM 3.00', '-RM 4.00']);
  });
});
