import { describe, expect, it } from 'vitest';
import { parseBill, parseReceipt, readable } from '../../src/shared/billText';

const today = '2026-12-25';
const suppliers = [{ id: 's1', name: 'Tepung Jaya Sdn Bhd' }, { id: 's2', name: 'Ali' }, { id: 's3', name: 'Ali Jaya Trading' }];
const bill = (text: string) => parseBill(text, { suppliers, today });

describe('a supplier bill', () => {
  it('reads an English tax invoice', () => {
    expect(bill(`TEPUNG JAYA SDN BHD (123456-A)
      Lot 5, Jalan Industri, 43000 Kajang
      Tel: 03-8734 1234   SST No: W10-1808-32000123
      TAX INVOICE
      Invoice No: INV-20931        Date: 03/12/2026
      Bill To: Kedai Roti Maju
      Flour 25kg      4   45.00   180.00
      Sugar           2   30.00    60.00
      Subtotal                    240.00
      Sales Tax 10%                24.00
      TOTAL PAYABLE           RM  264.00
      Due Date: 02/01/2027`)).toEqual({ supplierId: 's1', number: 'INV-20931', date: '2026-12-03', totalSen: 26400, sstSen: 2400 });
  });

  it('reads a Malay cash bill with cash and change lines', () => {
    expect(bill(`PERNIAGAAN MAKMUR ENTERPRISE
      No. 12 Jalan Pasar
      No. Bil : 004512
      Tarikh: 7 Disember 2026
      Telur gred A      30.00
      Jumlah Kecil      30.00
      Cukai SST 6%       1.80
      Jumlah Besar      31.80
      Tunai             50.00
      Baki              18.20`)).toEqual({ supplierName: 'PERNIAGAAN MAKMUR ENTERPRISE', number: '004512', date: '2026-12-07', totalSen: 3180, sstSen: 180 });
  });

  it('takes the value from the next line when the columns came apart', () => {
    expect(bill('GRAND TOTAL\nRM 1,234.50\nDate\n1.11.2026')).toEqual({ totalSen: 123450, date: '2026-11-01' });
  });

  it('prefers the rounded amount to the total before rounding, and uses cash less change to choose', () => {
    expect(bill('Total 10.02\nRounding Adj -0.02\nTotal Payable 10.00').totalSen).toBe(1000);
    expect(bill('Total 10.02\nTotal 10.00\nCash 20.00\nChange 10.00').totalSen).toBe(1000);
  });

  it('leaves the total empty when there are several plausible ones, or none it can be sure of', () => {
    expect(bill('Total 120.00\nTotal 135.00').totalSen).toBeUndefined();
    expect(bill('Grand Total 120.00\nAmount Due 500.00').totalSen).toBeUndefined();
    expect(bill('Subtotal 40.00\nTotal 2.40').totalSen).toBeUndefined();
    expect(bill('Subtotal 40.00\nTotal Discount 2.00\nTotal Qty 3\nTotal Tax 2.40\nCash 50.00').totalSen).toBeUndefined();
    expect(bill('Flour 45.00\nSugar 30.00').totalSen).toBeUndefined();
    expect(bill('Total -5.00').totalSen).toBeUndefined();
    expect(bill('Total 99999999999.00').totalSen).toBeUndefined();
  });

  it('adds sales and service tax, and takes no tax line it cannot be sure of', () => {
    expect(bill('Sales Tax 10.00\nService Tax 6.00\nTotal 200.00').sstSen).toBe(1600);
    expect(bill('SST 6% 100.00 6.00\nTotal 106.00').sstSen).toBe(600);
    expect(bill('SST 6.00\nSST 9.00\nTotal 106.00').sstSen).toBeUndefined();
    expect(bill('SST 90.00\nTotal 106.00').sstSen).toBeUndefined();
    expect(bill('Total (incl. SST) 106.00').sstSen).toBeUndefined();
    expect(bill('SST 6.00').sstSen).toBeUndefined();
  });

  it('reads dates day first, and refuses impossible, future, very old, due or competing ones', () => {
    expect(bill('Date: 05/12/26').date).toBe('2026-12-05');
    expect(bill('12-OCT-2026').date).toBe('2026-10-12');
    expect(bill('2026-10-12 14:22').date).toBe('2026-10-12');
    for (const text of ['Date: 31/02/2026', 'Date: 12/25/2026', 'Date: 01/01/2027', 'Date: 01/01/2020', 'Due date: 01/12/2026', '01/12/2026\n02/12/2026']) {
      expect(bill(text).date, text).toBeUndefined();
    }
    expect(bill('Delivered 02/12/2026\nDate 01/12/2026').date).toBe('2026-12-01');
  });

  it('matches only a known name that is surely meant', () => {
    expect(bill('ALI JAYA TRADING\nTotal 1.00').supplierId).toBe('s3');
    expect(bill('Tepung Jaya\nAli Jaya Trading').supplierId).toBeUndefined();
    expect(bill('Some Shop\nBill To: Tepung Jaya Sdn Bhd').supplierId).toBeUndefined();
    expect(bill('Invoice 12.50\nInvoice date 01/12/2026').number).toBeUndefined();
    expect(bill('Invoice No: A1\nInvoice No: B2').number).toBeUndefined();
  });

  it('treats the text as untrusted: no control characters, capped, and nothing from rubbish', () => {
    const name = bill(`\u202eEVIL\u0007 <b>x</b> ${'A'.repeat(500)} SDN BHD`).supplierName;
    expect(name?.length ?? 0).toBeLessThanOrEqual(120);
    expect(name ?? '').not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(bill('~~ ||| ;;; 1 2 3 4')).toEqual({});
    expect(bill('x'.repeat(100_000))).toEqual({});
  });
});

describe('an expense receipt', () => {
  it('reads who was paid, the day and the amount', () => {
    expect(parseReceipt('KEDAI HARDWARE SENTOSA\nResit 221\n20/12/2026 10:11\nPaku 3.50\nJUMLAH RM3.50\nTUNAI 5.00\nBAKI 1.50', today))
      .toEqual({ payee: 'KEDAI HARDWARE SENTOSA', date: '2026-12-20', amountSen: 350 });
    expect(parseReceipt('blurred', today)).toEqual({});
  });
});

describe('readability', () => {
  it('asks for a retake only when little came out, or little and unsure', () => {
    expect(readable({ text: 'x . ,', confidence: 95 })).toBe(false);
    expect(readable({ text: 'aa bb cc dd ee ff', confidence: 30 })).toBe(false);
    expect(readable({ text: 'aa bb cc dd ee ff', confidence: 80 })).toBe(true);
    expect(readable({ text: 'aa bb cc dd ee ff', confidence: null })).toBe(true);
    expect(readable({ text: Array(30).fill('word').join(' '), confidence: 30 })).toBe(true);
  });
});

describe('a footer about refunds or savings', () => {
  it.each(['Refund or exchange within 7 days with receipt', 'Refund only with receipt', 'Refunds are not given', 'Goods sold are not refundable',
    'Total Savings -3.00', 'Rounding -0.02', 'No refund receipt, no return', 'Refund amount is limited to the purchase price',
    'No refund', 'NO REFUND OR EXCHANGE', 'Refund within 7 days with receipt', 'Refund policy: 7 days', 'Strictly no cash refund'])('keeps the total: %s', (line) => {
    expect(bill(`TEPUNG JAYA SDN BHD\nTotal RM 45.00\n${line}`).totalSen).toBe(4500);
  });
  it.each(['Total after discount -45.00', 'Grand Total (incl. rounding) -45.00', 'Total 45.00 CR', 'Total A$45.00', 'CREDIT MEMO\nTotal RM 45.00'])(
    'leaves the total empty for money going back or another currency: %s', (text) => {
      expect(bill(`TEPUNG JAYA SDN BHD\n${text}`).totalSen).toBeFalsy();
    });
});

describe('a paper that is itself a refund', () => {
  it.each(['REFUND', 'Refund RM 45.00', 'REFUND NOTE', 'Refund receipt', 'REFUNDED', 'Refund Total 45.00', 'REFUND NOTE NO: RF-0012', 'Total Refund 45.00', 'CREDIT NOTE'])(
    'leaves the total empty: %s', (line) => {
      expect(parseReceipt(`KEDAI ABC\n${line}\nTotal RM 45.00`, '2026-12-25').amountSen).toBeFalsy();
    });
});
