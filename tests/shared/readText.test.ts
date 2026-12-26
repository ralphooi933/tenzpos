import { describe, expect, it } from 'vitest';
import { joinRows, readText } from '../../src/shared/readText';

describe('the text reader', () => {
  it('puts columns ML Kit read apart back into rows', () => {
    const line = (text: string, x: number, y: number) => ({ text, x, y, height: 20, confidence: 0.9 });
    expect(joinRows([line('Subtotal', 10, 100), line('TOTAL', 10, 140), line('90.00', 300, 102), line('95.40', 300, 137)]))
      .toEqual({ text: 'Subtotal 90.00\nTOTAL 95.40', confidence: 90 });
    expect(joinRows([])).toEqual({ text: '', confidence: null });
  });

  it('gives no reading, without failing, for a PDF or where it cannot run', async () => {
    expect(await readText({ mime: 'application/pdf', data: '' })).toBeNull();
    expect(typeof Worker).toBe('undefined');
    expect(await readText({ mime: 'image/jpeg', data: '/9j/' })).toBeNull();
  });
});
