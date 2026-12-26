import { formatRM, type Sen } from './money';
import { formatDateTimeDMY } from './time';
import { formatRate, formatWeight } from './weight';
import { legacyNameOf, legacyKindOf } from './paymentTypes';
import type { PaymentKind, PaymentMethod, SoldBy } from './types';
import { FILLER } from './receiptText';

export interface ReceiptInput {
  businessName: string;
  /** The outlet's name, printed under the business name; set only for a shop with more than one outlet. */
  outletName?: string;
  ssmNo: string;
  address: string;
  phone: string;
  sstNo: string | null;
  footerMessage: string;
  receiptNo: string;
  createdAt: string;
  staffName: string;
  /** The payment type id. */
  paymentMethod: PaymentMethod;
  /** The payment type's name as the shop calls it. Absent: the old fixed names. */
  paymentName?: string;
  /** The payment type's kind: only 'cash' prints Tendered and Change. Absent: the id 'cash' is cash. */
  paymentKind?: PaymentKind;
  /** `sku`, when known, is printed in place of a name the printer cannot show. */
  lines: Array<{
    name: string;
    qty: number;
    grossSen: Sen;
    discountSen: Sen;
    sku?: string;
    /** The item's name in a second language, printed under the name when the shop shows it. */
    nameAlt?: string;
    /** True when the printer font cannot show nameAlt (Chinese): it is printed as a bitmap by the tablet. */
    nameAltBitmap?: boolean;
    /** Sold by weight: printed as "350 g @ RM12.00/kg" under the name; the amount is the price of the whole weight. */
    weightG?: number;
    soldBy?: SoldBy;
    rateSen?: Sen;
    /** Printed under the item as "+ Name RM1.00"; the price is per unit and already inside grossSen. */
    addons?: Array<{ name: string; priceSen: Sen }>;
  }>;
  subtotalSen: Sen;
  discountSen: Sen;
  sstSen: Sen;
  /** The service charge; absent or 0 = none. SST on it is part of sstSen. */
  serviceChargeSen?: Sen;
  /** "Dine in" and so on; set only by a shop that uses order types. */
  orderType?: string;
  /** The queue number, e.g. "A-012". */
  queueNo?: string;
  roundingAdjustmentSen: Sen;
  totalSen: Sen;
  /** The part of the total a reservation deposit paid, and what of the deposit was given back. */
  depositSen?: Sen;
  depositReturnedSen?: Sen;
  tenderedSen: Sen | null;
  changeSen: Sen | null;
  /** Optional payment reference, printed under the payment method. */
  paymentRef?: string | null;
  isReprint: boolean;
  /** Pickup time of a pre-order paid ahead of collection; printed as a "Collect:" line. */
  collectAt?: string;
  /** Print the shop logo (a picture row) under the header. The picture itself is added by whoever draws or prints it. */
  logo?: boolean;
  /** Text or URL for the footer QR code. Empty or absent: no QR. */
  qrText?: string;
  /** The member on the sale: printed under the payment as the points earned, used, and the balance. */
  loyalty?: {
    memberName: string;
    tierName: string | null;
    pointsEarned: number;
    pointsRedeemed: number;
    /** The points balance after this sale. */
    pointsBalance: number;
    creditUsedSen: Sen;
    /** The store credit balance after this sale; shown only when the member has or used credit. */
    creditBalanceSen: Sen;
    /** The balances include activity the server had not confirmed when this was printed. */
    provisional?: boolean;
  };
}

/** What the payment line says: the type's name, else the old fixed name, else the id. */
const paymentLabel = (r: ReceiptInput): string => r.paymentName ?? legacyNameOf(r.paymentMethod);
const paymentIsCash = (r: ReceiptInput): boolean => (r.paymentKind ?? legacyKindOf(r.paymentMethod)) === 'cash';

/** Absolute value with 2 decimals, prefixed with `-` when negative. */
function amt(sen: Sen): string {
  const abs = Math.abs(sen);
  // Grouped like formatRM (the TOTAL line) so one receipt never mixes 1234.50 with RM 1,234.50.
  const text = `${String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${String(abs % 100).padStart(2, '0')}`;
  return sen < 0 ? `-${text}` : text;
}

/** Where to cut a long line: `size`, moved back so a wide drawn character is not split (see receiptText.ts). */
function cutAt(text: string, size: number): number {
  let n = size;
  while (n > 1 && text[n] === FILLER) n--;
  return n;
}

export function chunk(text: string, size: number): string[] {
  const out: string[] = [];
  for (let rest = text; rest.length > 0; ) {
    const n = cutAt(rest, size);
    out.push(rest.slice(0, n));
    rest = rest.slice(n);
  }
  return out.length > 0 ? out : [''];
}

export function centre(text: string, width: number): string[] {
  return chunk(text, width).map((part) => {
    const pad = width - part.length;
    const left = Math.floor(pad / 2);
    return ' '.repeat(left) + part + ' '.repeat(pad - left);
  });
}

/** Greedy word wrap; a single word longer than `size` is hard-broken. */
export function wrapWords(text: string, size: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of text.split(' ').filter((w) => w.length > 0)) {
    if (cur && cur.length + 1 + word.length <= size) {
      cur += ` ${word}`;
      continue;
    }
    if (word.length > size && cur && cur.length + 2 <= size) {
      // Over-long word: fill the rest of this line, then hard-break it.
      cur = `${cur} ${word}`;
    } else {
      if (cur) lines.push(cur);
      cur = word;
    }
    while (cur.length > size) {
      const n = cutAt(cur, size);
      lines.push(cur.slice(0, n));
      cur = cur.slice(n);
    }
  }
  lines.push(cur);
  return lines;
}

export function row(left: string, right: string, width: number): string[] {
  if (left.length + right.length + 1 <= width) {
    return [left + ' '.repeat(width - left.length - right.length) + right];
  }
  const parts = wrapWords(left, Math.max(1, width - right.length - 1));
  const last = parts.pop() as string;
  return [
    ...parts.map((p) => p + ' '.repeat(width - p.length)),
    last + ' '.repeat(Math.max(1, width - last.length - right.length)) + right,
  ];
}

/** MYT pickup time as `28/11/2026 10:00`. */
export function formatPickupAt(iso: string): string {
  return formatDateTimeDMY(iso);
}

/** A 1-bit picture, as the printer takes it: rows of widthBytes bytes, the leftmost dot in the top bit, 1 = black. */
export interface RasterImage {
  widthBytes: number;
  heightDots: number;
  data: Uint8Array;
}

export interface ReceiptRow {
  text: string;
  bold?: boolean;
  /** A picture row. 'logo' rows get `raster` from the tablet (and are skipped when there is none); 'qr' rows print `qr`. */
  kind?: 'logo' | 'qr';
  qr?: string;
  raster?: RasterImage;
  /** Printed double width and height (kitchen tickets). */
  big?: boolean;
  /** Always the printer's own font, even under "Always image" (the setup page's rulers). */
  plain?: boolean;
  /** Text the printer's font cannot show: the tablet draws it as a picture and sets `raster`. `text` is the fallback. */
  bitmapText?: string;
}

export function formatReceiptRows(r: ReceiptInput, width: 32 | 48): ReceiptRow[] {
  const rule = '-'.repeat(width);
  const out: ReceiptRow[] = [];
  const plain = (...lines: string[]): void => {
    for (const text of lines) out.push({ text });
  };
  const bold = (lines: string[]): void => {
    for (const text of lines) out.push({ text, bold: true });
  };
  if (r.isReprint) plain(...centre('** REPRINT **', width));
  if (r.logo) out.push({ text: '', kind: 'logo' });
  bold(centre(r.businessName, width));
  if (r.outletName?.trim()) plain(...centre(r.outletName.trim(), width));
  // Empty header fields are left out rather than printed as blank or label-only lines.
  if (r.ssmNo.trim()) plain(...centre(`SSM: ${r.ssmNo}`, width));
  if (r.address.trim()) plain(...centre(r.address, width));
  if (r.phone.trim()) plain(...centre(r.phone, width));
  if (r.sstNo) plain(...centre(`SST No: ${r.sstNo}`, width));
  plain(rule);
  plain(`Receipt: ${r.receiptNo}`);
  plain(formatDateTimeDMY(r.createdAt));
  plain(`Served by: ${r.staffName}`);
  if (r.collectAt) plain(`Collect: ${formatPickupAt(r.collectAt)}`);
  if (r.orderType) plain(r.orderType);
  if (r.queueNo) bold([`Queue: ${r.queueNo}`]);
  plain(rule);
  for (const line of r.lines) {
    const weighed = line.weightG !== undefined && line.soldBy !== undefined && line.soldBy !== 'unit';
    plain(...row(weighed ? line.name : `${line.qty}x ${line.name}`, amt(line.grossSen), width));
    if (line.nameAlt && line.nameAlt.trim() !== '') {
      if (line.nameAltBitmap) out.push({ text: `  ${line.nameAlt}`, bitmapText: line.nameAlt });
      else plain(...wrapWords(line.nameAlt, width - 2).map((t) => `  ${t}`));
    }
    if (weighed) {
      const rate = line.rateSen === undefined ? '' : ` @ ${formatRate(line.rateSen, line.soldBy as SoldBy)}`;
      plain(`  ${formatWeight(line.weightG as number)}${rate}`);
    }
    for (const a of line.addons ?? []) plain(...wrapWords(`+ ${a.name} RM${amt(a.priceSen)}`, width - 2).map((t) => `  ${t}`));
    if (line.discountSen > 0) plain(...row('  Discount', amt(-line.discountSen), width));
  }
  plain(rule);
  plain(...row('Subtotal', amt(r.subtotalSen), width));
  if (r.discountSen > 0) plain(...row('Discount', amt(-r.discountSen), width));
  if (r.serviceChargeSen) plain(...row('Service charge', amt(r.serviceChargeSen), width));
  if (r.sstSen > 0) plain(...row('SST', amt(r.sstSen), width));
  if (r.roundingAdjustmentSen !== 0) plain(...row('Rounding', amt(r.roundingAdjustmentSen), width));
  plain(rule);
  bold(row('TOTAL', formatRM(r.totalSen), width));
  const dep = r.depositSen ?? 0;
  const due = r.totalSen - dep;
  if (dep > 0) plain(...row('Deposit paid', amt(dep), width));
  if (dep === 0 || due > 0) plain(...row(paymentLabel(r), amt(due), width));
  if (r.depositReturnedSen) plain(...row('Deposit returned', amt(r.depositReturnedSen), width));
  if (r.paymentRef) plain(...wrapWords(`Ref: ${r.paymentRef}`, width));
  if (paymentIsCash(r) && (dep === 0 || due > 0)) {
    plain(...row('Tendered', amt(r.tenderedSen ?? 0), width));
    plain(...row('Change', amt(r.changeSen ?? 0), width));
  }
  plain(rule);
  if (r.loyalty) {
    const l = r.loyalty;
    plain(...wrapWords(`Member: ${l.memberName}${l.tierName ? ` (${l.tierName})` : ''}`, width));
    if (l.pointsEarned > 0) plain(...row('Points earned', String(l.pointsEarned), width));
    if (l.pointsRedeemed > 0) plain(...row('Points used', String(l.pointsRedeemed), width));
    plain(...row(l.pointsBalance < 0 ? 'Points owed' : 'Points balance', String(Math.abs(l.pointsBalance)), width));
    if (l.creditUsedSen > 0) plain(...row('Store credit used', amt(l.creditUsedSen), width));
    if (l.creditUsedSen > 0 || l.creditBalanceSen > 0) plain(...row('Store credit balance', amt(l.creditBalanceSen), width));
    if (l.provisional) plain(...wrapWords('Balances are confirmed when the till next syncs', width));
    plain(rule);
  }
  plain(...centre(r.footerMessage, width));
  if (r.qrText && r.qrText.trim() !== '') out.push({ text: '', kind: 'qr', qr: r.qrText.trim() });
  return out;
}

/** The receipt as plain text lines. Picture rows (logo, QR) are left out; the preview and the printer draw them. */
export function formatReceipt(r: ReceiptInput, width: 32 | 48): string[] {
  return formatReceiptRows(r, width)
    .filter((x) => x.kind === undefined)
    .map((x) => x.text);
}

/** The slip for a deposit taken on a reservation, or given back. Not a sales receipt: no tax, no points. */
export interface DepositSlipInput {
  businessName: string;
  outletName?: string;
  receiptNo: string;
  createdAt: string;
  staffName: string;
  customerName: string;
  partySize: number;
  reservedAt: string;
  amountSen: Sen;
  paymentName: string;
  paymentRef?: string | null;
  refunded?: boolean;
}

export function formatDepositRows(d: DepositSlipInput, width: 32 | 48): ReceiptRow[] {
  const rule = '-'.repeat(width);
  const out: ReceiptRow[] = [];
  const plain = (...lines: string[]): void => {
    for (const text of lines) out.push({ text });
  };
  const bold = (lines: string[]): void => {
    for (const text of lines) out.push({ text, bold: true });
  };
  bold(centre(d.businessName, width));
  if (d.outletName?.trim()) plain(...centre(d.outletName.trim(), width));
  bold(centre(d.refunded ? 'DEPOSIT REFUND' : 'DEPOSIT RECEIPT', width));
  plain(rule);
  plain(`Receipt: ${d.receiptNo}`);
  plain(formatDateTimeDMY(d.createdAt));
  plain(`Served by: ${d.staffName}`);
  plain(rule);
  plain(...wrapWords(`Reservation: ${d.customerName}, ${d.partySize} pax`, width));
  plain(...wrapWords(`For: ${formatPickupAt(d.reservedAt)}`, width));
  bold(row(d.refunded ? 'REFUNDED' : 'DEPOSIT', formatRM(d.amountSen), width));
  plain(...row(d.paymentName, amt(d.amountSen), width));
  if (d.paymentRef) plain(...wrapWords(`Ref: ${d.paymentRef}`, width));
  plain(rule);
  if (!d.refunded) plain(...wrapWords('This is not a sales receipt. The deposit comes off your bill.', width));
  return out;
}
