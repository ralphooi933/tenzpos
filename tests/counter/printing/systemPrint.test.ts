import { describe, expect, it, vi } from 'vitest';
import { createTextEncoder, toPrinterAscii, type BillInput } from '../../../src/domain';
import { parsePrinterConfig, savePrinterConfig } from '../../../src/counter/printing/config';
import { createPrintService } from '../../../src/counter/printing/service';
import { slipHtml } from '../../../src/counter/printing/systemHtml';
import type { SystemPrintJob } from '../../../src/counter/native/systemPrint';
import { testDeps } from '../helpers';

const encoder = createTextEncoder(toPrinterAscii);
const page = (html: string) => new DOMParser().parseFromString(html, 'text/html');

describe('slipHtml', () => {
  it('keeps the columns as text, on the chosen paper, and escapes what was typed', () => {
    const html = slipHtml(
      [{ text: 'Cake <b>&      9.00', bold: true }, { text: '' }, { text: 'BIG', big: true }],
      encoder,
      { width: 48, paper: 'a5', title: 'Bill <1>' },
    );
    expect(html).toContain('@page{size:A5;');
    expect(html).toContain('.slip{width:48ch;');
    expect(html).not.toContain('<b>');
    const doc = page(html);
    const lines = doc.querySelectorAll('.line');
    expect(lines[0]!.textContent).toBe('Cake <b>&      9.00');
    expect(lines[0]!.className).toBe('line b');
    expect(lines[2]!.className).toBe('line big');
    expect(doc.title).toBe('Bill <1>');
  });

  it('places other scripts on the printer columns instead of turning them into ?', () => {
    const html = slipHtml([{ text: encoder.encode('1x 面包          3.00') }], encoder, { width: 48, paper: 'a4', title: 't' });
    const spans = [...page(html).querySelectorAll('.cols span')];
    expect(spans.map((s) => s.textContent).join('|')).toContain('面包');
    expect(html).not.toContain('?');
    expect(spans.some((s) => s.getAttribute('style')!.startsWith('left:'))).toBe(true);
  });

  it('draws the QR code and shows the logo only when there is one', () => {
    const rows = [{ text: '', kind: 'logo' as const }, { text: '', kind: 'qr' as const, qr: 'https://example.test' }];
    const without = page(slipHtml(rows, encoder, { width: 48, paper: 'a4', title: 't' }));
    expect(without.querySelector('img')).toBeNull();
    expect(without.querySelector('svg.qr path')!.getAttribute('d')!.length).toBeGreaterThan(100);
    const withLogo = page(slipHtml(rows, encoder, { width: 48, paper: 'a4', title: 't', logoUrl: 'https://x.test/l.png?a="' }));
    expect(withLogo.querySelector('img.logo')!.getAttribute('src')).toBe('https://x.test/l.png?a="');
    expect(page(slipHtml(rows, encoder, { width: 48, paper: 'a4', title: 't' })).querySelector('script')).toBeNull();
  });
});

describe('printing to an office printer', () => {
  const bill: BillInput = {
    businessName: 'Kedai 面包', tableName: '5', at: '2026-12-24T10:00:00+08:00',
    lines: [{ name: 'Croissant', qty: 1, grossSen: 900 }], discountSen: 0, serviceChargeSen: 0, sstSen: 0, totalSen: 900,
  };

  async function setup() {
    const deps = testDeps();
    await savePrinterConfig(deps, { connection: { kind: 'system', paper: 'letter' }, cut: 'full', kickDrawer: true });
    const jobs: SystemPrintJob[] = [];
    const transport = vi.fn(() => {
      throw new Error('no bytes go to a system printer');
    });
    const service = createPrintService(deps, transport, { appVersion: '1', systemPrint: async (j) => void jobs.push(j) });
    return { deps, service, jobs, transport };
  }

  it('sends a page to the print screen, never bytes or a drawer kick', async () => {
    const { service, jobs, transport } = await setup();
    await service.printBill(bill);
    await service.printTest();
    await service.printDeposit(
      { businessName: 'Kedai', receiptNo: 'D1', createdAt: bill.at, staffName: 'B', customerName: 'A', partySize: 2, reservedAt: bill.at, amountSen: 100, paymentName: 'Cash' },
      { openDrawer: true },
    );
    expect(transport).not.toHaveBeenCalled();
    expect(jobs.map((j) => [j.name, j.paper])).toEqual([['Bill 5', 'letter'], ['Printer test', 'letter'], ['Deposit D1', 'letter']]);
    expect(jobs[0]!.html).toContain('面包');
    expect(jobs[0]!.html).toContain('Croissant');
    expect(jobs[1]!.html).not.toContain('ruler');
  });

  it('says it cannot open a cash drawer', async () => {
    const { service, jobs } = await setup();
    await expect(service.openDrawer()).rejects.toMatchObject({ code: 'no_drawer' });
    expect(jobs).toEqual([]);
  });

  it('keeps no cutter or drawer, and refuses an unknown paper', () => {
    expect(parsePrinterConfig({ connection: { kind: 'system', paper: 'a4' }, cut: 'full', kickDrawer: true })).toEqual({
      connection: { kind: 'system', paper: 'a4' }, cut: 'none', kickDrawer: false, paperWidth: 48,
    });
    expect(parsePrinterConfig({ connection: { kind: 'system', paper: 'a3' } })).toBeNull();
    expect(parsePrinterConfig({ connection: { kind: 'system', paper: 'toString' } })).toBeNull();
  });
});
