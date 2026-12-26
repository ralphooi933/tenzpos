import { describe, it, expect } from 'vitest';
import { createPrintService } from '../../../src/counter/printing/service';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import type { PrinterConfig, PrinterTransport } from '../../../src/counter/printing/types';
import type { Preorder, Sale, Settings } from '../../../src/counter/db/schema';
import { formatOrderSlip, formatReceipt, type OrderSlipInput, type ReceiptInput } from '../../../src/domain';
import { testDeps } from '../helpers';

const dec = (b: Uint8Array): string => String.fromCharCode(...b);
const KICK = [0x1b, 0x70, 0x00, 0x19, 0xfa].join(',');

const lanConfig = (over: Partial<PrinterConfig> = {}): PrinterConfig => ({
  connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
  cut: 'full',
  kickDrawer: true,
  ...over,
});

async function seed(deps: ReturnType<typeof testDeps>) {
  await deps.db.settings.put({
    id: 'settings', deviceId: 'dev-1', businessName: 'Demo Bakery', ssmNo: '', address: '', phone: '',
    footerMessage: 'Thanks', sst: { enabled: false, rateBp: 600, sstNo: '' }, paymentMethods: ['cash'],
    receiptWidth: 32,
  } as Settings);
  await deps.db.staff.put({ id: 'st1', name: 'Aina', role: 'staff', active: true } as never);
}

const order = (over: Partial<Preorder> = {}): Preorder =>
  ({
    id: 'po1', customerName: 'Siti Aminah', phone: '012-3456789', pickupAt: '2026-11-28T10:00:00+08:00',
    notes: 'Write Happy Birthday', status: 'open', saleId: null, version: 1, staffId: 'st1',
    createdAt: '2026-11-20T01:00:00.000Z', updatedAt: '2026-11-20T01:00:00.000Z',
    lines: [
      { variantId: 'cake6', qty: 1, itemName: 'Chocolate Cake', variantName: 'Chocolate Cake 6in' },
      { variantId: 'croissant', qty: 2, itemName: 'Butter Croissant', variantName: 'Butter Croissant' },
    ],
    frozenLines: [], dueSen: 1200, cancelReason: '', cancelledBy: null, cancelledAt: null,
    ...over,
  }) as unknown as Preorder;

function capture() {
  const sent: Uint8Array[] = [];
  const tails: Array<Uint8Array | undefined> = [];
  const transport: PrinterTransport = {
    async send(b, tail) {
      sent.push(b);
      tails.push(tail);
    },
  };
  return { sent, tails, make: () => transport };
}

describe('order slip', () => {
  const input: OrderSlipInput = {
    businessName: 'Demo Bakery', customerName: 'Siti', phone: '0123', pickupAt: '2026-11-28T10:00:00+08:00',
    notes: '', createdAt: '2026-11-20T01:00:00.000Z', staffName: 'Aina',
    lines: [{ name: 'Butter Croissant', qty: 2 }], dueSen: 1200,
  };

  it('formats an unpaid slip with the header, pickup time and amount due', () => {
    const text = formatOrderSlip(input, 32);
    expect(text.some((l) => l.trim() === 'ORDER — NOT PAID')).toBe(true);
    expect(text.some((l) => l === 'Collect: 28/11/2026 10:00')).toBe(true);
    expect(text.some((l) => l.includes('2x Butter Croissant'))).toBe(true);
    expect(text.some((l) => l.includes('RM 12.00 due at collection'))).toBe(true);
    expect(text.every((l) => l.length <= 32)).toBe(true);
  });

  it('a paid slip has no amount due', () => {
    const text = formatOrderSlip({ ...input, dueSen: null }, 32).join('\n');
    expect(text).toContain('ORDER — PAID');
    expect(text).not.toContain('due at collection');
  });

  it('a receipt with a collect time prints the Collect line', () => {
    const r = {
      businessName: 'B', ssmNo: '', address: '', phone: '', sstNo: null, footerMessage: 'x', receiptNo: 'T1-1',
      createdAt: '2026-11-20T01:00:00.000Z', staffName: 'A', paymentMethod: 'card', lines: [], subtotalSen: 0,
      discountSen: 0, sstSen: 0, roundingAdjustmentSen: 0, totalSen: 0, tenderedSen: null, changeSen: null, isReprint: false,
    } as ReceiptInput;
    expect(formatReceipt({ ...r, collectAt: '2026-11-28T10:00:00+08:00' }, 32)).toContain('Collect: 28/11/2026 10:00');
    expect(formatReceipt(r, 32).join('\n')).not.toContain('Collect:');
  });
});

describe('print service printOrderSlip', () => {
  it('sends the slip as plain ASCII and never kicks the drawer, even when the option is ticked', async () => {
    const deps = testDeps();
    await seed(deps);
    await deps.db.preorders.put(order());
    await savePrinterConfig(deps, lanConfig({ kickDrawer: true }));
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printOrderSlip('po1');
    expect(cap.sent).toHaveLength(1);
    const text = dec(cap.sent[0] as Uint8Array);
    expect(text).toMatch(/ORDER - NOT PAID {1,}[\n]/);
    expect(text).toContain('Siti Aminah');
    expect(text).toContain('Collect: 28/11/2026 10:00\n');
    expect(text).toContain('RM 12.00 due at collection');
    expect(text).toContain('Write Happy Birthday');
    expect(cap.tails[0]).toBeUndefined();
    expect([...(cap.sent[0] as Uint8Array)].join(',')).not.toContain(KICK);
  });

  it('rejects for an unknown order and with no printer set up', async () => {
    const deps = testDeps();
    await seed(deps);
    const cap = capture();
    const svc = createPrintService(deps, cap.make, { appVersion: '1.0.0' });
    await expect(svc.printOrderSlip('po1')).rejects.toMatchObject({ code: 'not_configured' });
    await savePrinterConfig(deps, lanConfig());
    await expect(svc.printOrderSlip('nope')).rejects.toThrow();
    expect(cap.sent).toHaveLength(0);
  });

  it('a receipt for a sale paid ahead of pickup carries the Collect line, one collected at the counter does not', async () => {
    const deps = testDeps();
    await seed(deps);
    const sale = (id: string): Sale =>
      ({
        id, requestId: `r-${id}`, receiptNo: `T1-${id}`, shiftId: 'sh1', staffId: 'st1', createdAt: '2026-11-20T04:00:00.000Z',
        source: 'preorder', preorderId: 'po1', paymentMethod: 'card', tenderedSen: null, changeSen: null,
        summary: { subtotalSen: 900, promotionDiscountSen: 0, voucherDiscountSen: 0, manualDiscountSen: 0, sstSen: 0, roundingAdjustmentSen: 0, totalSen: 900 },
        status: 'completed',
      }) as unknown as Sale;
    await deps.db.sales.bulkPut([sale('a'), sale('b')]);
    await deps.db.preorders.put(order({ saleId: 'a', status: 'open', frozenLines: null, dueSen: null }));
    await savePrinterConfig(deps, lanConfig());
    const cap = capture();
    const svc = createPrintService(deps, cap.make, { appVersion: '1.0.0' });
    await svc.printSale('a');
    expect(dec(cap.sent[0] as Uint8Array)).toContain('Collect: 28/11/2026 10:00\n');
    // Sale 'b' is a different sale than the order's own payment: no Collect line.
    await svc.printSale('b');
    expect(dec(cap.sent[1] as Uint8Array)).not.toContain('Collect:');
  });
});
