import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDemoServer } from '../../../src/backoffice/demo/boot';
import { DEMO_OWNER_ID, DEMO_SHOP_ID } from '../../../src/backoffice/demo/seed';
import type { BoDeps } from '../../../src/backoffice/deps';
import {
  buildExportFiles, previewExport, recordExport, sign, totalsOf, type Preview,
} from '../../../src/backoffice/services/einvoice';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { crc32 } from '../../../src/backoffice/services/zip';
import { taxSubtotals, toUblDocument } from '../../../src/domain/einvoice';
import { as } from '../../server/harness';
import { pgliteGateway } from '../pgliteGateway';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

/*
 * The e-invoice amounts against the sales report, over the demo café (SST, cash rounding, discounts, refunds, voids, two
 * outlets) plus service charge with SST, a void on a later day and a refund in a later month.
 */

type Row = Record<string, any>;
const sum = (rows: Row[], key: string) => rows.reduce((a, r) => a + Number(r[key] ?? 0), 0);

/** The stored (not compressed) files of a zip made by zipFiles. */
function unzip(zip: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const out = new Map<string, Uint8Array>();
  for (let at = 0; view.getUint32(at, true) === 0x04034b50; ) {
    const size = view.getUint32(at + 18, true);
    const n = view.getUint16(at + 26, true);
    const data = zip.slice(at + 30 + n, at + 30 + n + size);
    expect(view.getUint32(at + 14, true)).toBe(crc32(data));
    out.set(new TextDecoder().decode(zip.slice(at + 30, at + 30 + n)), data);
    at += 30 + n + size;
  }
  return out;
}

describe('e-invoice amounts', () => {
  let db: PGlite;
  let deps: BoDeps;
  let months: string[];
  let outlets: Array<string | null>;

  const q = <T,>(sql: string, params: unknown[] = []) => as(db, DEMO_OWNER_ID, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
  const monthEnd = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).toISOString().slice(0, 10);
  const report = async (m: string, outlet: string | null) =>
    (await q<{ rows: Row[] }>(`select bo_report('sales_summary', $1::date, $2::date, $3::uuid) as r`, [`${m}-01`, monthEnd(m), outlet])).rows;

  beforeAll(async () => {
    db = await openDemoServer(null);
    deps = { gw: pgliteGateway(db, { userId: DEMO_OWNER_ID }), now: () => new Date(), newId: () => 'x', pinIterations: 1000 };
    resetFixtureSeq();
    // Dine-in with service charge and its SST, part refunded in the next month.
    await seedSale(db, { id: 'sc1', at: '2026-10-20T05:00:00Z', receiptNo: 'T1-900001', staffId: 'stf-aina', totalSen: 1165, roundingSen: -1,
      lines: [{ variantId: 'cat-0-i0-v0', netSen: 1000, costSen: 300, qty: 2, sstSen: 60 }] });
    await db.query(`update sale_lines set sst_rate_bp = 600 where sale_id = 'sc1'`);
    await db.query(`update sales set order_type = 'dine_in', service_charge_sen = 100, service_charge_sst_sen = 6, sst_sen = 66, total_before_rounding_sen = 1166 where id = 'sc1'`);
    await seedRefund(db, { id: 'sc1r', saleId: 'sc1', at: '2026-11-03T03:00:00Z', approvedBy: 'stf-owner', lines: [{ qty: 1, netSen: 500, costSen: 300, sstSen: 30 }] });
    await db.query(`update refunds set service_charge_sen = 50, service_charge_sst_sen = 3, total_sen = 583 where id = 'sc1r'`);
    // Voided the day after it was sold.
    await seedSale(db, { id: 'late', at: '2026-10-21T09:00:00Z', receiptNo: 'T1-900002', staffId: 'stf-raj', status: 'voided', lines: [{ variantId: 'cat-0-i0-v0', netSen: 700 }] });
    await seedRefund(db, { id: 'latev', saleId: 'late', at: '2026-10-22T01:00:00Z', approvedBy: 'stf-owner', isVoid: true, lines: [{ qty: 1, netSen: 700, costSen: 200 }] });
    months = (await db.query<{ m: string }>(
      `select to_char(business_date, 'YYYY-MM') as m from sales union select to_char(created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM') from refunds order by m`,
    )).rows.map((r) => r.m);
    outlets = [null, ...(await db.query<{ id: string }>(`select id from outlets where shop_id = $1 order by sort_order`, [DEMO_SHOP_ID])).rows.map((r) => r.id)];
  }, 180_000);
  afterAll(async () => db.close());

  it('equal the sales report to the sen, for every month and outlet', async () => {
    expect(outlets).toHaveLength(3);
    let refunds = 0;
    for (const m of months) {
      for (const o of outlets) {
        const p = await previewExport(deps, m, o);
        const r = await report(m, o);
        const t = totalsOf(p.documents);
        expect([m, o, t.payableSen, t.sstSen, t.chargeSen, t.roundingSen, t.netSen]).toEqual(
          [m, o, sum(r, 'netSen'), sum(r, 'sstSen'), sum(r, 'serviceChargeSen'), sum(r, 'roundingSen'), sum(r, 'revenueSen')]);
        expect(p.report.netSen).toBe(t.payableSen);
        for (const d of p.documents) {
          expect([d.no, d.netSen + d.chargeSen + d.sstSen + d.roundingSen]).toEqual([d.no, d.payableSen]);
          expect([d.no, sum(taxSubtotals(d), 'taxableSen'), sum(taxSubtotals(d), 'taxSen')]).toEqual([d.no, d.netSen + d.chargeSen, d.sstSen]);
          expect([d.no, sum(d.receipts, 'payableSen')]).toEqual([d.no, d.payableSen]);
          if (d.kind === 'credit_note') refunds += 1;
        }
      }
      // The shop-wide export is the outlets' exports put together.
      const all = (await previewExport(deps, m, null)).documents.map((d) => d.no).sort();
      const each = (await Promise.all(outlets.slice(1).map((o) => previewExport(deps, m, o)))).flatMap((p) => p.documents.map((d) => d.no)).sort();
      expect(all).toEqual(each);
    }
    expect(refunds).toBeGreaterThan(3);
    const nov = await previewExport(deps, '2026-11', null);
    expect(nov.documents.find((d) => d.no === 'CN-T1-900001-1')).toMatchObject({
      chargeSen: 50, sstSen: 33, netSen: 500, payableSen: 583, original: { no: expect.stringContaining('CONS-202610-') },
    });
  });

  it('writes one UBL document per invoice, with matching totals, and a summary spreadsheet', async () => {
    const m = months[months.length - 1]!;
    const done = await recordExport(deps, m, null, false);
    const files = await buildExportFiles(done, new Date('2026-12-01T02:03:04Z'), () => 'Main');
    const zip = unzip(files.zip);
    expect(files.name).toBe(`einvoice_${m}.zip`);
    expect(zip.size).toBe(done.documents.length + 1);
    let payable = 0;
    for (const d of done.documents) {
      const name = `${d.kind === 'credit_note' ? 'credit-notes' : 'invoices'}/${d.no}.json`;
      const inv = JSON.parse(new TextDecoder().decode(zip.get(name))).Invoice[0];
      const money = (x: any) => Math.round(x[0]._ * 100);
      const total = inv.LegalMonetaryTotal[0];
      expect(money(total.PayableAmount)).toBe(d.payableSen);
      expect(money(total.TaxInclusiveAmount) + money(total.PayableRoundingAmount)).toBe(d.payableSen);
      expect(money(total.TaxExclusiveAmount) + money(inv.TaxTotal[0].TaxAmount)).toBe(money(total.TaxInclusiveAmount));
      expect(money(total.LineExtensionAmount) + money(total.ChargeTotalAmount)).toBe(money(total.TaxExclusiveAmount));
      expect(inv.InvoiceLine.reduce((a: number, l: any) => a + money(l.LineExtensionAmount), 0)).toBe(d.netSen);
      for (const l of inv.InvoiceLine) {
        const discount = l.AllowanceCharge ? money(l.AllowanceCharge[0].Amount) : 0;
        expect(money(l.ItemPriceExtension[0].Amount) - discount).toBe(money(l.LineExtensionAmount));
      }
      expect(inv.InvoiceTypeCode[0]._).toBe(d.kind === 'credit_note' ? '02' : '01');
      expect(inv.IssueDate[0]._).toBe('2026-12-01');
      expect(inv.IssueTime[0]._).toBe('02:03:04Z');
      if (d.kind === 'credit_note') expect(inv.BillingReference[0].InvoiceDocumentReference[0].ID[0]._).toBe(d.original!.no);
      if (d.kind === 'consolidated') {
        expect(inv.AccountingCustomerParty[0].Party[0].PartyIdentification[0].ID[0]._).toBe('EI00000000010');
      }
      payable += sign(d) * d.payableSen;
    }
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(zip.get('summary.xlsx')!.buffer as ArrayBuffer);
    const ws = wb.getWorksheet('Documents')!;
    expect(Math.round(Number(ws.getRow(ws.rowCount).getCell(12).value) * 100)).toBe(payable);
    expect(wb.getWorksheet('Receipts')!.rowCount - 1).toBe(done.documents.reduce((a, d) => a + d.receipts.length, 0));
  });

  it('gives two numbers that read the same as file names two files', async () => {
    const p = await previewExport(deps, months[0]!, null);
    const d = p.documents[0]!;
    const files = await buildExportFiles({ ...p, documents: [{ ...d, no: 'A/B' }, { ...d, no: 'A:B' }] }, new Date(), () => 'Main');
    expect([...unzip(files.zip).keys()].filter((n) => n.endsWith('.json')).map((n) => n.split('/')[1])).toEqual(['A_B.json', 'A_B_2.json']);
  });

  it('refuses a document whose parts do not add up, and uses the general TIN only when none was given', () => {
    const base: Preview['documents'][number] = {
      key: 'k', kind: 'invoice', no: 'X', outletId: 'o', periodStart: '2026-11-01', periodEnd: '2026-11-01', saleId: 's', refundId: null,
      isVoid: false, buyer: { name: 'A', tin: '', id_type: 'PASSPORT', id_no: 'A1234567', email: '', phone: '1', address1: 'x',
        address2: '', city: 'y', postcode: '', state_code: '17', country_code: 'SGP' }, original: null, lines: [], charges: [],
      netSen: 100, chargeSen: 0, sstSen: 0, roundingSen: 0, payableSen: 101, receipts: [], status: 'new', previousPayableSen: null,
      newReceipts: 0, exportedReceipts: 0, lastExportedAt: null, lastExportedBy: null,
    };
    const supplier = { supplier_name: 'S', tin: 'C1', reg_type: 'BRN' as const, reg_no: '1', sst_no: '', ttx_no: '', msic_code: '10711',
      business_activity: 'b', tax_type: '02' as const, address1: 'a', address2: '', city: 'c', postcode: '1', state_code: '14', email: '', phone: '1' };
    expect(() => toUblDocument(base, supplier, new Date())).toThrow('do not add up');
    const ok = JSON.stringify(toUblDocument({ ...base, payableSen: 100 }, supplier, new Date()));
    expect(ok).toContain('EI00000000020');
    expect(ok).toContain('"SGP"');
  });
});
