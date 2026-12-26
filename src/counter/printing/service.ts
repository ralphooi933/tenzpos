import {
  billRowsForPrinter,
  encodeKitchenTicket,
  formatKitchenRows,
  encodeDrawerKick,
  encodeReceipt,
  encodeTestPage,
  orderSlipRowsForPrinter,
  receiptRowsForPrinter,
  type BillInput,
  type KitchenSlip,
  depositRowsForPrinter,
  createTextEncoder,
  toPrinterAscii,
  type DepositSlipInput,
  type Encode,
  type ReceiptRow,
} from '../../domain';
import { ValidationError } from '../services/errors';
import type { Deps } from '../services/deps';
import type { SystemPrintJob } from '../native/systemPrint';
import { slipHtml, type SlipRow } from './systemHtml';
import { collectAtForSale, orderSlipInput, receiptInputFromSale } from '../services/receipt';
import { loadPrinterConfig } from './config';
import { attachReceiptPictures } from './receiptImages';
import { loadPrintLanguage } from './language';
import { rowsForLanguage, type CanvasFactory } from './textImages';
import { setupTestRows } from './testPage';
import { logoPublicUrl } from './logoUrl';
import { findPaymentType } from '../services/paymentTypes';
import { isNative } from '../native/platform';
import { onDevice } from '../../shared/mode';
import { withTimeout } from './timeout';
import { PrinterError, type PrinterConfig, type PrinterConnection, type PrinterTransport } from './types';

/** One print job (connect, send, close) gets this long before the queue moves on. */
const JOB_TIMEOUT_MS = 20_000;
const PREPARE_TIMEOUT_MS = 120_000;
/** Android's print screen waits for the person to choose a printer and tap Print. */
const SYSTEM_TIMEOUT_MS = 300_000;

export interface PrintService {
  isConfigured(): Promise<boolean>;
  printSale(saleId: string, o?: { reprint?: boolean }): Promise<void>;
  printLast(): Promise<{ receiptNo: string }>;
  printTest(): Promise<void>;
  /** The printer setup's test page, on a printer that is not saved yet. It never opens the drawer. */
  printSetupTest(config: PrinterConfig): Promise<void>;
  /** Sends only the drawer kick to the saved printer (or the one given): no paper, no cut. */
  openDrawer(config?: PrinterConfig): Promise<void>;
  /** The slip for a pre-order. It never opens the cash drawer: no money is taken by it. */
  printOrderSlip(preorderId: string): Promise<void>;
  /** A table's bill before payment. It never opens the cash drawer. */
  printBill(bill: BillInput): Promise<void>;
  /** A reservation deposit (or its refund); cash opens the drawer. */
  printDeposit(slip: DepositSlipInput, o?: { openDrawer?: boolean }): Promise<void>;
  /** A kitchen ticket, on the station's own printer when one is given, else the receipt printer. */
  printKitchen(slip: KitchenSlip, o?: { printer?: PrinterConfig | null; reprint?: boolean; note?: string | undefined }): Promise<void>;
}

export function createPrintService(
  deps: Deps,
  makeTransport: (c: PrinterConnection) => PrinterTransport,
  env: { appVersion: string; jobTimeoutMs?: number; prepareTimeoutMs?: number; canvas?: CanvasFactory; systemPrint?: (job: SystemPrintJob) => Promise<void> },
): PrintService {
  const jobTimeoutMs = env.jobTimeoutMs ?? JOB_TIMEOUT_MS;
  // A permission prompt waits on a person, so it gets its own, longer limit; it must still end, or the queue stalls.
  const prepareTimeoutMs = env.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
  const { db } = deps;
  let tail: Promise<unknown> = Promise.resolve();
  const inflight = new Map<string, Promise<unknown>>();

  /** One job at a time; a call whose key is already queued or running shares that job. */
  function enqueue<T>(key: string, job: () => Promise<T>): Promise<T> {
    const existing = inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = tail.then(job);
    tail = p.catch(() => undefined);
    inflight.set(key, p);
    const clear = (): void => {
      inflight.delete(key);
    };
    p.then(clear, clear);
    return p;
  }

  /** Sends the bytes with a hard time limit. On timeout the link is closed so the next job starts clean. */
  async function deliver(c: PrinterConnection, bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    const transport = makeTransport(c);
    // May wait on the user (permission prompt): outside the job limit, under its own longer one.
    if (transport.prepare) await withTimeout(transport.prepare(), prepareTimeoutMs, 'permission check');
    try {
      // Pictures make long slips large, and a Bluetooth link is slow: a second more for every 8 KB.
      await withTimeout(transport.send(bytes, tail), jobTimeoutMs + Math.floor(bytes.length / 8192) * 1000, 'print job');
    } catch (e) {
      if (e instanceof PrinterError && e.code === 'timeout') await transport.close?.().catch(() => undefined);
      throw e;
    }
  }

  /**
   * Lays a slip out and prints it: ESC/POS bytes to a receipt printer, or a page to Android's print screen. `build` lays the
   * slip out at `width` columns; `bytes` turns its rows into what the printer takes.
   */
  async function output<R extends SlipRow & { raster?: ReceiptRow['raster']; plain?: boolean }>(
    config: PrinterConfig,
    job: {
      width: 32 | 48;
      name: string;
      build: (encode?: Encode) => R[];
      bytes: (rows: R[]) => Uint8Array;
      kick?: boolean;
      logoUrl?: string | null | undefined;
    },
  ): Promise<void> {
    const c = config.connection;
    if (c.kind === 'system') {
      if (!env.systemPrint) throw new PrinterError('unsupported');
      // Every script is kept (the browser's fonts draw them), so the language setting does not apply.
      const encoder = createTextEncoder(toPrinterAscii);
      const html = slipHtml(job.build(encoder.encode), encoder, { width: job.width, paper: c.paper, title: job.name, logoUrl: job.logoUrl });
      await withTimeout(env.systemPrint({ html, name: job.name, paper: c.paper }), SYSTEM_TIMEOUT_MS, 'print screen');
      return;
    }
    let rows = rowsForLanguage(job.build, { language: await loadPrintLanguage(deps), width: job.width, canvas: env.canvas });
    if (job.logoUrl !== undefined) {
      rows = (await attachReceiptPictures(rows as ReceiptRow[], { receiptWidth: job.width, logoUrl: job.logoUrl })) as R[];
    }
    await deliver(c, job.bytes(rows), job.kick ? encodeDrawerKick() : undefined);
  }

  async function requireConfig(): Promise<PrinterConfig> {
    const config = await loadPrinterConfig(deps);
    if (!config) throw new PrinterError('not_configured');
    return config;
  }

  /** The paper this printer takes. */
  async function paperWidth(config: PrinterConfig, shop?: 32 | 48): Promise<32 | 48> {
    return config.paperWidth ?? shop ?? (await db.settings.get('settings'))?.receiptWidth ?? 32;
  }

  async function sendSale(config: PrinterConfig, saleId: string, reprint: boolean): Promise<string> {
    const sale = await db.sales.get(saleId);
    if (!sale) throw new ValidationError('sale not found');
    const [lines, settings, staff] = await Promise.all([
      db.saleLines.where('saleId').equals(saleId).toArray(),
      db.settings.get('settings'),
      db.staff.get(sale.staffId),
    ]);
    if (!settings) throw new ValidationError('settings missing');
    const paymentType = await findPaymentType(deps, sale.paymentMethod);
    const input = receiptInputFromSale(sale, lines, settings, staff?.name ?? '', reprint, await collectAtForSale(db, sale), paymentType);
    const width = await paperWidth(config, settings.receiptWidth);
    // The drawer opens only for a first print of a cash sale with the option ticked, and only after
    // the receipt itself was written (the transport sends this as a separate final write).
    // A payment type decides whether it opens the drawer (a cash-kind type does by default); an old sale's id falls back to 'cash'.
    const kick = config.kickDrawer && !reprint && (paymentType ? paymentType.opensDrawer : sale.paymentMethod === 'cash');
    await output(config, {
      width,
      name: `Receipt ${sale.receiptNo}`,
      build: (encode) => receiptRowsForPrinter(input, width, encode),
      bytes: (rows) => encodeReceipt(rows, { width, cut: config.cut }),
      kick,
      logoUrl: await logoPublicUrl(deps, settings.receiptLogoUrl),
    });
    return sale.receiptNo;
  }

  return {
    async isConfigured() {
      // A server shop's web build cannot reach a printer, so Print stays off there.
      if (!isNative() && !onDevice()) return false;
      return (await loadPrinterConfig(deps)) !== null;
    },

    printSale(saleId, o) {
      const reprint = o?.reprint === true;
      return enqueue(`sale:${saleId}:${reprint}`, async () => {
        const config = await requireConfig();
        await sendSale(config, saleId, reprint);
      });
    },

    printLast() {
      return enqueue('last', async () => {
        const config = await requireConfig();
        const last = await db.sales.orderBy('createdAt').last();
        if (!last) throw new ValidationError('no sales to reprint');
        return { receiptNo: await sendSale(config, last.id, true) };
      });
    },

    printOrderSlip(preorderId) {
      return enqueue(`slip:${preorderId}`, async () => {
        const config = await requireConfig();
        const order = await db.preorders.get(preorderId);
        if (!order) throw new ValidationError('pre-order not found');
        const [settings, staff] = await Promise.all([db.settings.get('settings'), db.staff.get(order.staffId)]);
        if (!settings) throw new ValidationError('settings missing');
        const width = await paperWidth(config, settings.receiptWidth);
        const input = orderSlipInput(order, settings, staff?.name ?? '');
        // No drawer kick: a slip is not a sale.
        await output(config, {
          width,
          name: 'Order slip',
          build: (encode) => orderSlipRowsForPrinter(input, width, encode),
          bytes: (rows) => encodeReceipt(rows, { width, cut: config.cut }),
        });
      });
    },

    printBill(bill) {
      return enqueue(`bill:${bill.tableName}:${bill.at}`, async () => {
        const config = await requireConfig();
        const width = await paperWidth(config);
        await output(config, {
          width,
          name: `Bill ${bill.tableName}`,
          build: (encode) => billRowsForPrinter(bill, width, encode),
          bytes: (rows) => encodeReceipt(rows, { width, cut: config.cut }),
        });
      });
    },

    printDeposit(slip, o) {
      return enqueue(`deposit:${slip.receiptNo}:${slip.refunded === true}`, async () => {
        const config = await requireConfig();
        const width = await paperWidth(config);
        await output(config, {
          width,
          name: `Deposit ${slip.receiptNo}`,
          build: (encode) => depositRowsForPrinter(slip, width, encode),
          bytes: (rows) => encodeReceipt(rows, { width, cut: config.cut }),
          kick: config.kickDrawer && o?.openDrawer === true,
        });
      });
    },

    printKitchen(slip, o) {
      return enqueue(`kitchen:${slip.number}:${slip.sentAt}:${o?.reprint === true}`, async () => {
        const config = o?.printer ?? (await requireConfig());
        const width = await paperWidth(config);
        await output(config, {
          width,
          name: `Kitchen ${slip.number}`,
          build: (encode) => formatKitchenRows(slip, width, { reprint: o?.reprint === true, note: o?.note, ...(encode ? { encode } : {}) }),
          bytes: (rows) => encodeKitchenTicket(rows, { width, cut: config.cut }),
        });
      });
    },

    openDrawer(given) {
      return enqueue(given ? `drawer:${JSON.stringify(given.connection)}` : 'drawer', async () => {
        const config = given ?? (await requireConfig());
        if (config.connection.kind === 'system') throw new PrinterError('no_drawer');
        // The kick is the whole payload, so nothing is printed or cut.
        await deliver(config.connection, encodeDrawerKick());
      });
    },

    printSetupTest(config) {
      return enqueue(`setup-test:${JSON.stringify(config)}`, async () => {
        const settings = await db.settings.get('settings');
        // Drawn 58 mm wide whatever was chosen: the width is not known yet, and that fits both papers.
        await output(config, {
          width: 32,
          name: 'Printer test',
          build: await setupTestRows(deps, { rulers: config.connection.kind !== 'system' }),
          bytes: (rows) => encodeReceipt(rows, { width: config.paperWidth ?? settings?.receiptWidth ?? 32, cut: config.cut }),
        });
      });
    },

    printTest() {
      return enqueue('test', async () => {
        const config = await requireConfig();
        const settings = await db.settings.get('settings');
        if (config.connection.kind === 'system') {
          await output(config, { width: 32, name: 'Printer test', build: await setupTestRows(deps, { rulers: false }), bytes: () => new Uint8Array() });
          return;
        }
        const bytes = encodeTestPage(
          { width: await paperWidth(config, settings?.receiptWidth), cut: config.cut },
          {
            deviceId: settings?.deviceId ?? 'unknown',
            appVersion: env.appVersion,
            when: deps.now().toISOString().slice(0, 16).replace('T', ' '),
          },
        );
        await deliver(config.connection, bytes);
      });
    },
  };
}
