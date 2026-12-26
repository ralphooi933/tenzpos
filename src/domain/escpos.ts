import { encodeRaster } from './logo';
import { formatOrderSlipRows, type OrderSlipInput, formatBillRows, type BillInput } from './orderSlip';
import { formatDepositRows, formatReceiptRows, type DepositSlipInput, type RasterImage, type ReceiptInput, type ReceiptRow } from './receipt';

export type CutMode = 'full' | 'partial' | 'none';
export interface EscposOptions {
  width: 32 | 48;
  cut: CutMode;
}

const MAP: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '–': '-',
  '—': '-',
  '×': 'x',
  '…': '...',
  ' ': ' ',
};

/** Printer-safe ASCII: accents stripped, common punctuation mapped, any other code point becomes one `?`. */
export function toPrinterAscii(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFD').replace(/[̀-ͯ]/g, '')) {
    const mapped = MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const cp = ch.codePointAt(0) as number;
    out += cp >= 0x20 && cp <= 0x7e ? ch : '?';
  }
  return out;
}

const NOT_PRINTABLE_NOTE = '(name not printable)';

/** A name the printer cannot show: half or more of its characters came out as `?`. */
function mostlyUnprintable(ascii: string): boolean {
  let marks = 0;
  for (const ch of ascii) if (ch === '?') marks++;
  return ascii.length > 0 && marks * 2 >= ascii.length;
}

/** Turns a text field into what the column maths lays out. The default is printable ASCII. */
export type Encode = (s: string) => string;

/** The rows' constant punctuation made printable, leaving the placeholders of drawn text alone. */
const tidy =
  (encode?: Encode) =>
  (r: ReceiptRow): ReceiptRow => ({
    ...r,
    text: encode ? r.text.replace(/[^\x20-\x7e\uE000-\uF8FF]+/g, toPrinterAscii) : toPrinterAscii(r.text),
  });

/**
 * The receipt rows exactly as the printer will print them. Every text field is turned into printable
 * ASCII BEFORE layout, so the column maths counts printed characters (a decomposed accent or an emoji is
 * one printed character, not two). An item whose name is mostly `?` prints its SKU (or "Item") instead,
 * with one "(name not printable)" note at the bottom.
 * With `encode` (receiptText.ts) other scripts are kept as placeholders to be drawn, and nothing is replaced.
 */
export function receiptRowsForPrinter(r: ReceiptInput, width: 32 | 48, encode?: Encode): ReceiptRow[] {
  const text: Encode = encode ?? toPrinterAscii;
  let replaced = false;
  const lines = r.lines.map((l) => {
    const name = text(l.name);
    const addons = l.addons?.map((a) => ({ ...a, name: text(a.name) }));
    // The second-language name: Latin text prints as text; Chinese and the like cannot, so the tablet draws it as a picture.
    let alt: Partial<typeof l> = {};
    if (l.nameAlt !== undefined && l.nameAlt.trim() !== '') {
      if (encode) alt = { nameAlt: encode(l.nameAlt.trim()), nameAltBitmap: false };
      else {
      const altAscii = toPrinterAscii(l.nameAlt);
      alt = mostlyUnprintable(altAscii) ? { nameAlt: l.nameAlt.trim(), nameAltBitmap: true } : { nameAlt: altAscii, nameAltBitmap: false };
      }
    }
    const rest = { ...l, ...(addons ? { addons } : {}), ...alt };
    if (encode || !mostlyUnprintable(name)) return { ...rest, name };
    replaced = true;
    const sku = toPrinterAscii(l.sku ?? '').trim();
    return { ...rest, name: sku && !mostlyUnprintable(sku) ? sku : 'Item' };
  });
  const input: ReceiptInput = {
    ...r,
    businessName: text(r.businessName),
    ...(r.outletName !== undefined ? { outletName: text(r.outletName) } : {}),
    ssmNo: text(r.ssmNo),
    address: text(r.address),
    phone: text(r.phone),
    sstNo: r.sstNo === null ? null : text(r.sstNo),
    footerMessage: text(r.footerMessage),
    ...(r.paymentName !== undefined ? { paymentName: text(r.paymentName) } : {}),
    receiptNo: text(r.receiptNo),
    staffName: text(r.staffName),
    lines,
    ...(r.orderType !== undefined ? { orderType: text(r.orderType) } : {}),
    ...(r.queueNo !== undefined ? { queueNo: text(r.queueNo) } : {}),
    ...(r.paymentRef ? { paymentRef: text(r.paymentRef) } : {}),
    ...(r.loyalty
      ? { loyalty: { ...r.loyalty, memberName: text(r.loyalty.memberName), tierName: r.loyalty.tierName === null ? null : text(r.loyalty.tierName) } }
      : {}),
  };
  const rows = formatReceiptRows(input, width);
  if (replaced) rows.push({ text: NOT_PRINTABLE_NOTE });
  return rows;
}

/** A table's bill as the printer will print it: every text field is made printable before layout. */
export function billRowsForPrinter(b: BillInput, width: 32 | 48, encode?: Encode): ReceiptRow[] {
  const text: Encode = encode ?? toPrinterAscii;
  return formatBillRows(
    {
      ...b,
      businessName: text(b.businessName),
      tableName: text(b.tableName),
      lines: b.lines.map((l) => ({ ...l, name: text(l.name), ...(l.addons ? { addons: l.addons.map(text) } : {}) })),
    },
    width,
  ).map(tidy(encode));
}

/** The order slip rows as the printer will print them: every text field is made printable first. */
export function orderSlipRowsForPrinter(o: OrderSlipInput, width: 32 | 48, encode?: Encode): ReceiptRow[] {
  const text: Encode = encode ?? toPrinterAscii;
  return formatOrderSlipRows(
    {
      ...o,
      businessName: text(o.businessName),
      customerName: text(o.customerName),
      phone: text(o.phone),
      notes: text(o.notes),
      staffName: text(o.staffName),
      lines: o.lines.map((l) => ({ ...l, name: text(l.name), ...(l.addons ? { addons: l.addons.map(text) } : {}) })),
    },
    width,
  ).map(tidy(encode));
}

/** A deposit slip as the printer will print it. */
export function depositRowsForPrinter(d: DepositSlipInput, width: 32 | 48, encode?: Encode): ReceiptRow[] {
  const text: Encode = encode ?? toPrinterAscii;
  return formatDepositRows(
    {
      ...d,
      businessName: text(d.businessName),
      customerName: text(d.customerName),
      ...(encode
        ? {
            ...(d.outletName !== undefined ? { outletName: encode(d.outletName) } : {}),
            staffName: encode(d.staffName),
            paymentName: encode(d.paymentName),
            ...(d.paymentRef ? { paymentRef: encode(d.paymentRef) } : {}),
          }
        : {}),
    },
    width,
  ).map(tidy(encode));
}

/** ASCII text cut into lines of at most `width` characters. */
function fit(text: string, width: number): string[] {
  const a = toPrinterAscii(text);
  const out: string[] = [];
  for (let i = 0; i < a.length; i += width) out.push(a.slice(i, i + width));
  return out.length > 0 ? out : [''];
}

/** Most bytes the footer QR carries (what a version 10 QR at error correction M holds). */
export const QR_PRINT_MAX_BYTES = 213;

/** The bytes stored in the printer's QR memory: the text as UTF-8, empty text gives nothing, over-long text is refused. */
export function qrPayload(text: string): number[] {
  const bytes = [...new TextEncoder().encode(text.trim())];
  if (bytes.length > QR_PRINT_MAX_BYTES) throw new RangeError(`QR text is over ${QR_PRINT_MAX_BYTES} bytes`);
  return bytes;
}

export class EscposBuilder {
  private readonly bytes: number[] = [];

  private push(...b: number[]): this {
    this.bytes.push(...b);
    return this;
  }

  init(): this {
    return this.push(0x1b, 0x40, 0x1b, 0x74, 0x00, 0x1b, 0x52, 0x00);
  }
  text(s: string): this {
    const a = toPrinterAscii(s);
    for (let i = 0; i < a.length; i++) this.bytes.push(a.charCodeAt(i));
    return this.push(0x0a);
  }
  bold(on: boolean): this {
    return this.push(0x1b, 0x45, on ? 1 : 0);
  }
  size(w: 1 | 2, h: 1 | 2): this {
    return this.push(0x1d, 0x21, ((w - 1) << 4) | (h - 1));
  }
  align(a: 'left' | 'center' | 'right'): this {
    return this.push(0x1b, 0x61, a === 'left' ? 0 : a === 'center' ? 1 : 2);
  }
  feed(n: number): this {
    return this.push(0x1b, 0x64, Math.max(0, Math.min(255, Math.trunc(n))));
  }
  cut(mode: CutMode): this {
    if (mode === 'none') return this;
    return this.push(0x1d, 0x56, mode === 'full' ? 0 : 1);
  }
  kick(): this {
    return this.push(0x1b, 0x70, 0x00, 0x19, 0xfa);
  }
  /** Prints a 1-bit picture (GS v 0, in bands). */
  raster(r: RasterImage): this {
    return this.push(...encodeRaster(r));
  }
  /**
   * Prints a QR code with the printer's own command (GS ( k, model 2, error correction M). `moduleSize` is dots per module (1 to 16).
   * The text is sent as UTF-8; more than QR_PRINT_MAX_BYTES is cut off by the caller (see qrPayload).
   */
  qr(text: string, moduleSize = 6): this {
    const data = qrPayload(text);
    if (data.length === 0) return this;
    const size = Math.max(1, Math.min(16, Math.trunc(moduleSize)));
    const len = data.length + 3;
    return this.push(
      0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00, // model 2
      0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, size, // module size
      0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31, // error correction M
      0x1d, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30, ...data, // store
      0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30, // print
    );
  }
  build(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** Module size of the footer QR: 6 dots on 58 mm paper is about 25 mm across, 8 on 80 mm. */
const qrModuleSize = (width: 32 | 48): number => (width === 32 ? 6 : 8);

export function encodeReceipt(rows: ReceiptRow[], o: EscposOptions): Uint8Array {
  const b = new EscposBuilder().init();
  for (const r of rows) {
    if (r.raster) {
      b.align('center').raster(r.raster).align('left');
    } else if (r.kind === 'logo' || r.bitmapText !== undefined) {
      continue; // no picture (logo not downloaded yet, or text pictures are off): print without it
    } else if (r.kind === 'qr') {
      b.align('center').text('').qr(r.qr ?? '', qrModuleSize(o.width)).align('left').text('');
    } else {
      b.bold(r.bold === true).text(r.text);
    }
  }
  return b.bold(false).feed(4).cut(o.cut).build();
}

/** The cash drawer pulse, sent on its own after the receipt has been written. */
export function encodeDrawerKick(): Uint8Array {
  return new EscposBuilder().kick().build();
}

export function encodeTestPage(
  o: EscposOptions,
  info: { deviceId: string; appVersion: string; when: string },
): Uint8Array {
  const ruler = '12345678901234567890123456789012345678901234567890'.slice(0, o.width);
  const b = new EscposBuilder().init().text(ruler);
  b.bold(true).text('Bold sample line').bold(false);
  b.size(2, 2).text('RM 12.50').size(1, 1);
  for (const line of [`Device: ${info.deviceId}`, `Version: ${info.appVersion}`, info.when]) {
    for (const part of fit(line, o.width)) b.text(part);
  }
  return b.text(ruler).feed(4).cut(o.cut).build();
}
