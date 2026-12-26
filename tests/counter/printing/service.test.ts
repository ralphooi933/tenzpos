import { describe, it, expect, vi } from 'vitest';
import { encodeDrawerKick } from '../../../src/domain';
import { createPrintService } from '../../../src/counter/printing/service';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import { PrinterError, type PrinterConfig, type PrinterTransport } from '../../../src/counter/printing/types';
import { ValidationError } from '../../../src/counter/services/errors';
import type { Sale, SaleLine, Settings } from '../../../src/counter/db/schema';
import { testDeps } from '../helpers';
import { fakeCanvas } from './fakeCanvas';

const KICK = [0x1b, 0x70, 0x00, 0x19, 0xfa].join(',');
const dec = (b: Uint8Array): string => String.fromCharCode(...b);

const lanConfig = (over: Partial<PrinterConfig> = {}): PrinterConfig => ({
  connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
  cut: 'full',
  kickDrawer: false,
  ...over,
});

async function seed(deps: ReturnType<typeof testDeps>, width: 32 | 48 = 32) {
  const settings = {
    id: 'settings', deviceId: 'dev-1', businessName: 'Demo Bakery', ssmNo: '', address: '', phone: '',
    footerMessage: 'Thanks', sst: { enabled: false, rateBp: 600, sstNo: '' }, paymentMethods: ['cash'],
    receiptWidth: width,
  } as Settings;
  await deps.db.settings.put(settings);
  await deps.db.staff.put({ id: 'st1', name: 'Aina', role: 'staff', active: true } as never);
}

async function addSale(
  deps: ReturnType<typeof testDeps>,
  id: string,
  receiptNo: string,
  createdAt: string,
  paymentMethod = 'cash',
) {
  const sale = {
    id, requestId: `r-${id}`, receiptNo, shiftId: 'sh1', staffId: 'st1', createdAt, source: 'counter',
    preorderId: null, paymentMethod, tenderedSen: 1000, changeSen: 100,
    summary: { subtotalSen: 900, promotionDiscountSen: 0, voucherDiscountSen: 0, manualDiscountSen: 0, sstSen: 0,
      roundingAdjustmentSen: 0, totalSen: 900 },
    voucherProvisional: false, voucherStatus: 'none', manualDiscountReasons: [], status: 'completed',
  } as unknown as Sale;
  const line = {
    id: `l-${id}`, saleId: id, lineIndex: 0, itemName: 'Croissant', variantName: 'Croissant', qty: 1, grossSen: 900,
    promotionDiscountSen: 0, manualDiscountSen: 0, cartDiscountSen: 0, manualDiscountReason: null,
  } as unknown as SaleLine;
  await deps.db.sales.put(sale);
  await deps.db.saleLines.put(line);
}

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

describe('print service', () => {
  it('printSale encodes the sale at settings.receiptWidth and sends it once', async () => {
    for (const width of [32, 48] as const) {
      const deps = testDeps();
      await seed(deps, width);
      await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
      await savePrinterConfig(deps, lanConfig());
      const cap = capture();
      await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printSale('s1');
      expect(cap.sent.length).toBe(1);
      const text = dec(cap.sent[0] as Uint8Array);
      expect(text).toContain('Receipt: T1-000001\n');
      expect(text).toContain('Served by: Aina\n');
      expect(text).toContain(`${'-'.repeat(width)}\n`);
      expect(text).not.toContain('-'.repeat(width + 1));
      expect(text).not.toContain('REPRINT');
    }
  });

  it('printSale with reprint adds ** REPRINT ** and never kicks the drawer', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await savePrinterConfig(deps, lanConfig({ kickDrawer: true }));
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printSale('s1', { reprint: true });
    expect(dec(cap.sent[0] as Uint8Array)).toContain('** REPRINT **');
    expect(cap.tails[0]).toBeUndefined();
    expect([...(cap.sent[0] as Uint8Array)].join(',')).not.toContain(KICK);
  });

  it('a first cash print kicks the drawer, as a separate tail write, only when config.kickDrawer is true', async () => {
    for (const kick of [true, false]) {
      const deps = testDeps();
      await seed(deps);
      await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
      await savePrinterConfig(deps, lanConfig({ kickDrawer: kick }));
      const cap = capture();
      await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printSale('s1');
      // The kick is never inside the receipt bytes: it is the transport's tail, written after them.
      expect([...(cap.sent[0] as Uint8Array)].join(',')).not.toContain(KICK);
      expect(cap.tails[0] === undefined ? '' : [...cap.tails[0]].join(',')).toBe(kick ? KICK : '');
    }
  });

  it('a card, DuitNow or E-wallet sale never kicks the drawer, even when the option is ticked', async () => {
    for (const method of ['card', 'duitnow', 'tng']) {
      const deps = testDeps();
      await seed(deps);
      await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z', method);
      await savePrinterConfig(deps, lanConfig({ kickDrawer: true }));
      const cap = capture();
      await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printSale('s1');
      expect(cap.tails[0]).toBeUndefined();
    }
  });

  it('printLast and printTest never kick the drawer', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await savePrinterConfig(deps, lanConfig({ kickDrawer: true }));
    const cap = capture();
    const svc = createPrintService(deps, cap.make, { appVersion: '1.0.0' });
    await svc.printLast();
    await svc.printTest();
    expect(cap.tails).toEqual([undefined, undefined]);
  });

  it('a sale with a Chinese item name prints "Item" and the note, never ? garbage in the name column', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await deps.db.saleLines.update('l-s1', { itemName: '红豆面包', variantName: '红豆面包' });
    await savePrinterConfig(deps, lanConfig());
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).printSale('s1');
    const text = dec(cap.sent[0] as Uint8Array);
    expect(text).toContain('1x Item');
    expect(text).toContain('(name not printable)\n');
    expect(text).not.toContain('????');
  });

  it('printLast prints the newest sale by createdAt as a reprint and returns its receiptNo; with no sales it throws ValidationError', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    const cap = capture();
    const svc = createPrintService(deps, cap.make, { appVersion: '1.0.0' });
    await expect(svc.printLast()).rejects.toBeInstanceOf(ValidationError);
    expect(cap.sent.length).toBe(0);
    await addSale(deps, 'newest', 'T1-000009', '2026-11-21T04:00:00.000Z');
    await addSale(deps, 'old', 'T1-000001', '2026-11-20T04:00:00.000Z');
    expect(await svc.printLast()).toEqual({ receiptNo: 'T1-000009' });
    const text = dec(cap.sent[0] as Uint8Array);
    expect(text).toContain('Receipt: T1-000009');
    expect(text).toContain('** REPRINT **');
  });

  it('printTest sends the test page and works with no sale in the database', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '9.8.7' }).printTest();
    const text = dec(cap.sent[0] as Uint8Array);
    expect(text).toContain('RM 12.50');
    expect(text).toContain('dev-1');
    expect(text).toContain('9.8.7');
  });

  it('openDrawer sends exactly the drawer kick bytes to the saved connection and nothing else', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).openDrawer();
    expect(cap.sent).toEqual([encodeDrawerKick()]);
    expect(cap.tails).toEqual([undefined]);
  });

  it('openDrawer with no saved config rejects not_configured and sends nothing', async () => {
    const deps = testDeps();
    await seed(deps);
    const cap = capture();
    const err = await createPrintService(deps, cap.make, { appVersion: '1.0.0' }).openDrawer().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'not_configured' });
    expect(cap.sent.length).toBe(0);
  });

  it('with no saved config every call rejects PrinterError not_configured and sends nothing', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    const cap = capture();
    const svc = createPrintService(deps, cap.make, { appVersion: '1.0.0' });
    expect(await svc.isConfigured()).toBe(false);
    for (const call of [() => svc.printSale('s1'), () => svc.printLast(), () => svc.printTest()]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PrinterError);
      expect(err).toMatchObject({ code: 'not_configured' });
    }
    expect(cap.sent.length).toBe(0);
  });

  it('two printSale calls issued at once send one job at a time, in order', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await addSale(deps, 's2', 'T1-000002', '2026-11-20T05:00:00.000Z');
    await savePrinterConfig(deps, lanConfig());
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const releases: Array<() => void> = [];
    const transport: PrinterTransport = {
      async send(b) {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(/Receipt: (\S+)/.exec(dec(b))?.[1] ?? '?');
        await new Promise<void>((r) => releases.push(r));
        active--;
      },
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
    const p1 = svc.printSale('s1');
    const p2 = svc.printSale('s2');
    await vi_waitFor(() => releases.length === 1);
    expect(order).toEqual(['T1-000001']);
    releases[0]?.();
    await vi_waitFor(() => releases.length === 2);
    releases[1]?.();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['T1-000001', 'T1-000002']);
    expect(maxActive).toBe(1);
  });

  it('a failed job does not block the next one', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await savePrinterConfig(deps, lanConfig());
    let n = 0;
    const transport: PrinterTransport = {
      async send() {
        if (n++ === 0) throw new PrinterError('unreachable');
      },
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
    await expect(svc.printSale('s1')).rejects.toMatchObject({ code: 'unreachable' });
    await expect(svc.printSale('s1')).resolves.toBeUndefined();
    expect(n).toBe(2);
  });

  it('a double tap (same saleId, second call while the first is in flight) sends one receipt', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await savePrinterConfig(deps, lanConfig());
    let sends = 0;
    let release: () => void = () => {};
    const transport: PrinterTransport = {
      async send() {
        sends++;
        await new Promise<void>((r) => (release = r));
      },
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
    const a = svc.printSale('s1');
    const b = svc.printSale('s1');
    await vi_waitFor(() => sends === 1);
    release();
    await Promise.all([a, b]);
    expect(sends).toBe(1);
  });

  it('a transport that never resolves times out with PrinterError timeout, closes the link and does not block the next job', async () => {
    const deps = testDeps();
    await seed(deps);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await savePrinterConfig(deps, lanConfig());
    let closed = 0;
    let n = 0;
    const transport: PrinterTransport = {
      async send() {
        if (n++ === 0) await new Promise<never>(() => {});
      },
      async close() {
        closed++;
      },
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0', jobTimeoutMs: 30 });
    await expect(svc.printSale('s1')).rejects.toMatchObject({ code: 'timeout' });
    expect(closed).toBe(1);
    await expect(svc.printSale('s1')).resolves.toBeUndefined();
    expect(n).toBe(2);
  });

  it('the default job timeout is 20 seconds', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    vi.useFakeTimers();
    try {
      const transport: PrinterTransport = { send: () => new Promise<never>(() => {}) };
      const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
      let outcome = 'pending';
      void svc.printTest().then(
        () => (outcome = 'resolved'),
        (e: unknown) => (outcome = (e as PrinterError).code),
      );
      await vi.advanceTimersByTimeAsync(19_000);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(outcome).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 30 s permission prompt in prepare() does not count against the 20 s job timeout', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const transport: PrinterTransport = {
        prepare: () => new Promise<void>((r) => setTimeout(() => (events.push('granted'), r()), 30_000)),
        send: async () => void events.push('send'),
      };
      const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
      let outcome = 'pending';
      void svc.printTest().then(
        () => (outcome = 'ok'),
        (e: unknown) => (outcome = (e as PrinterError).code),
      );
      await vi.advanceTimersByTimeAsync(31_000);
      expect(outcome).toBe('ok');
      expect(events).toEqual(['granted', 'send']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the timeout still applies to send after a quick prepare', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    const transport: PrinterTransport = { prepare: async () => {}, send: () => new Promise<never>(() => {}) };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0', jobTimeoutMs: 30 });
    await expect(svc.printTest()).rejects.toMatchObject({ code: 'timeout' });
  });

  it('a prepare that never settles times out and does not block the next job', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    let calls = 0;
    let sent = 0;
    const transport: PrinterTransport = {
      prepare: () => (calls++ === 0 ? new Promise<never>(() => {}) : Promise.resolve()),
      send: async () => void sent++,
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0', prepareTimeoutMs: 30 });
    await expect(svc.printTest()).rejects.toMatchObject({ code: 'timeout' });
    expect(sent).toBe(0);
    await svc.printTest();
    expect(sent).toBe(1);
  });

  it('a prepare that fails (permission denied) rejects the job with that error and sends nothing', async () => {
    const deps = testDeps();
    await seed(deps);
    await savePrinterConfig(deps, lanConfig());
    let sent = 0;
    const transport: PrinterTransport = {
      prepare: async () => {
        throw new PrinterError('permission_denied');
      },
      send: async () => void sent++,
    };
    const svc = createPrintService(deps, () => transport, { appVersion: '1.0.0' });
    await expect(svc.printTest()).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toBe(0);
  });
});


async function vi_waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not met');
}

describe('printing in other languages and the setup test page', () => {
  it('a Chinese item name is drawn when a canvas is there, and saved paper width wins over the shop setting', async () => {
    const deps = testDeps();
    await seed(deps, 32);
    await addSale(deps, 's1', 'T1-000001', '2026-11-20T04:00:00.000Z');
    await deps.db.saleLines.update('l-s1', { itemName: '红豆面包', variantName: '红豆面包' });
    await savePrinterConfig(deps, lanConfig({ paperWidth: 48 }));
    const cap = capture();
    await createPrintService(deps, cap.make, { appVersion: '1', canvas: fakeCanvas().make }).printSale('s1');
    const out = dec(cap.sent[0] as Uint8Array);
    expect(out).toContain('\x1dv0\x00H\x00'); // 72 bytes across: 576 dots
    expect(out).toContain('-'.repeat(48));
    expect(out).not.toContain('not printable');
  });

  it('the setup test page prints on an unsaved printer: rulers as text, a sample as pictures, a QR, no drawer kick', async () => {
    const deps = testDeps();
    await seed(deps);
    const cap = capture();
    const canvas = fakeCanvas();
    await createPrintService(deps, cap.make, { appVersion: '1', canvas: canvas.make }).printSetupTest(lanConfig({ kickDrawer: true }));
    const out = dec(cap.sent[0] as Uint8Array);
    expect(out).toContain('12345678901234567890123456789012\n');
    expect(out).toContain(`${'1234567890'.repeat(4)}12345678\n`);
    expect(out).toContain('\x1dv0\x000\x00');
    expect(out).toContain('\x1d(k');
    expect(canvas.texts.map((t) => t.text)).toContain('தமிழ் ரொட்டி');
    expect(cap.tails[0]).toBeUndefined();
  });
});
