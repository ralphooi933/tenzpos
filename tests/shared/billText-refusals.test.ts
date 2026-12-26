// Papers and statements where a wrong value would be easy to fill in: an empty field is better.
import { describe, expect, it } from 'vitest';
import { parseBill, parseReceipt } from '../../src/shared/billText';
import { guessMapping, preview } from '../../src/backoffice/services/statementCsv';

const suppliers = [{ id: 's1', name: 'Tepung Jaya Sdn Bhd' }];
const bill = (t: string) => parseBill(t, { suppliers, today: '2026-12-25' });

describe('a total is left empty when it is not plainly money to pay in ringgit', () => {
  it.each([
    'Tepung Jaya Sdn Bhd\nCREDIT NOTE\nTotal 120.00',
    'Tepung Jaya Sdn Bhd\nTotal (120.00)',
    'Tepung Jaya Sdn Bhd\nTotal 120.00-',
    'Tepung Jaya Sdn Bhd\nTotal USD 120.00',
    'Evil Enterprise\nTotal 120.00\nAmount payable 9,120.00',
  ])('%j', (text) => expect(bill(text).totalSen).toBeUndefined());

  it('also on a receipt, and still reads a total with tax added', () => {
    expect(parseReceipt('Kedai Ali\nTotal 10.00\nAmount due 900.00', '2026-12-25').amountSen).toBeUndefined();
    expect(bill('Tepung Jaya Sdn Bhd\nTotal 100.00\nSST 6% 6.00\nGrand Total 106.00').totalSen).toBe(10600);
  });
});

describe('a known supplier that does not head the paper', () => {
  it('is not chosen', () => {
    const g = bill('Evil Enterprise\nAuthorised dealer of Tepung Jaya\nTotal 120.00');
    expect(g.supplierId).toBeUndefined();
    expect(bill('Tepung Jaya Sdn Bhd\nLot 5, Kedai Besar\nTotal 120.00').supplierId).toBe('s1');
  });
});

describe('a statement with a DR/CR column', () => {
  const head = ['Date', 'Description', 'Amount', 'Dr/Cr'];
  const rows = [head, ['03/04/2026', 'a', '10.00', 'DR'], ['04/04/2026', 'b', '5.00', 'CR']];
  it('reads money out as money out', () => {
    expect(preview(rows, guessMapping(rows)).lines.map((l) => l.amount_sen)).toEqual([-1000, 500]);
  });
  it('knows D and K, and a column with no name', () => {
    const dk = [['Tarikh', 'Keterangan', 'Amaun', ''], ['03/04/2026', 'a', '10.00', 'D'], ['04/04/2026', 'b', '5.00', 'K']];
    expect(preview(dk, guessMapping(dk)).lines.map((l) => l.amount_sen)).toEqual([-1000, 500]);
  });
  it('refuses the upload when the column is left out', () => {
    expect(preview(rows, { ...guessMapping(rows), drcr: null }).problems).not.toEqual([]);
  });
});

describe('totals that are not money to pay, and discounts on the way to one', () => {
  const total = (...lines: string[]) => parseBill(['Kedai Aina Sdn Bhd', '1 Jalan Satu, Ipoh', ...lines].join('\n'), { suppliers: [], today: '2026-12-25' }).totalSen;
  it.each([
    [['Total (120.00)']], [['Total 120.00-']], [['Total -120.00']], [['CREDIT NOTE', 'Total 120.00']], [['CREDIT MEMO', 'Total 120.00']],
    [['REFUND', 'Total 120.00']], [['Refund Receipt', 'Total 120.00']], [['Total USD 120.00']], [['Total $120.00']], [['Total 120.00 CR']],
    [['Total 120.00', 'Amount payable 9,120.00']],
  ])('%j is left empty', (lines) => { expect(total(...lines)).toBeUndefined(); });
  it.each([
    [['Subtotal 50.00', 'Total Discount -5.00', 'Grand Total 45.00'], 4500],
    [['Total 113.20', 'SST 6.80', 'Grand Total 120.00'], 12000],
    [['Total RM 45.00', 'No refund or exchange', 'Refund policy: none'], 4500],
  ])('%j is still read', (lines, sen) => { expect(total(...lines)).toBe(sen); });
});

describe('refund papers and refund footers on real looking bills', () => {
  const bill = (extra: string) => parseBill(`KEDAI RUNCIT ALI SDN BHD\nTarikh: 20/12/2026\nReceipt No: R1234\nItem A 25.00\nTotal RM 25.00\n${extra}`, { suppliers: [], today: '2026-12-25' }).totalSen;
  it.each([
    'REFUND', '*** REFUND ***', 'REFUND RECEIPT', 'SALES REFUND RECEIPT', 'REFUND RECEIPT - CUSTOMER COPY', 'Refund Note No: RN-123', 'Refund Receipt#: 100234',
    'Refund Receipt No: R99 Date: 20/12/2026', 'Refund Receipt No. 0042 Cashier: Siti', 'REFUND RM 25.00', 'CASH REFUND 25.00', 'CASH REFUND RM25.00', 'TOTAL REFUND 25.00',
    'Refund Amount: RM 25.00', 'Refund Amount (RM) 25.00', 'Refund Amount (RM): 25.00', 'Refund Total (MYR) 25.00', 'Refund Amount 25.00 Cash',
  ])('"%s" gives no total', (line) => { expect(bill(line)).toBeUndefined(); });
  it.each([
    'Goods sold are not refundable', 'No refund receipt, no return', 'No cash refund', 'No refund.', 'Non-refundable deposit', 'Refund amount is limited to the purchase price',
    'Refund within 7 days with receipt', 'Refund within 7 days', 'Refund receipt must be kept for 14 days', 'Exchange only. No refund.', 'REFUND POLICY: 7 days',
    'Refund: see counter', 'Refund not allowed after 3 days', 'Cash refund only with this receipt', 'Refund by exchange only', 'Tiada refund', 'Tiada bayaran balik',
    'Tidak boleh refund', 'Bukan refund', 'Refund dalam 7 hari dengan resit', 'Polisi refund: 7 hari', 'Refund melalui pertukaran sahaja',
  ])('the footer "%s" keeps the total', (line) => { expect(bill(line)).toBe(2500); });
  it('a long line that only looks like a refund is read at once', () => {
    const from = performance.now();
    for (const tail of ['rm1 ', 'no1-', '1.', 'ab12']) bill(`Refund ${tail.repeat(60)}!x`);
    expect(performance.now() - from).toBeLessThan(500);
  });
});
