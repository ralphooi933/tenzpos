import { formatRM, type Sen } from './money';
import { centre, formatPickupAt, wrapWords, type ReceiptRow } from './receipt';
import { formatDateTimeDMY } from './time';

/** What the counter prints when it takes a pre-order: who, when, what, and whether money is owed. */
export interface OrderSlipInput {
  businessName: string;
  customerName: string;
  phone: string;
  /** The pickup time. */
  pickupAt: string;
  notes: string;
  /** When the order was taken. */
  createdAt: string;
  staffName: string;
  lines: Array<{ name: string; qty: number; addons?: string[] }>;
  /** What the customer still owes at collection, or null when the order is already paid. */
  dueSen: Sen | null;
}

export function formatOrderSlipRows(o: OrderSlipInput, width: 32 | 48): ReceiptRow[] {
  const rule = '-'.repeat(width);
  const out: ReceiptRow[] = [];
  const plain = (...lines: string[]): void => {
    for (const text of lines) out.push({ text });
  };
  const bold = (lines: string[]): void => {
    for (const text of lines) out.push({ text, bold: true });
  };
  bold(centre(o.businessName, width));
  bold(centre(o.dueSen === null ? 'ORDER — PAID' : 'ORDER — NOT PAID', width));
  plain(rule);
  bold(wrapWords(o.customerName, width));
  if (o.phone.trim()) plain(...wrapWords(o.phone, width));
  bold([`Collect: ${formatPickupAt(o.pickupAt)}`]);
  plain(`Taken: ${formatDateTimeDMY(o.createdAt)}`);
  plain(`Served by: ${o.staffName}`);
  plain(rule);
  for (const l of o.lines) {
    plain(...wrapWords(`${l.qty}x ${l.name}`, width));
    for (const a of l.addons ?? []) plain(...wrapWords(`+ ${a}`, width - 2).map((t) => `  ${t}`));
  }
  if (o.notes.trim()) {
    plain(rule);
    plain(...wrapWords(`Notes: ${o.notes.trim()}`, width));
  }
  plain(rule);
  if (o.dueSen === null) plain(...centre('Paid in full', width));
  else bold(centre(`${formatRM(o.dueSen)} due at collection`, width));
  return out;
}

export function formatOrderSlip(o: OrderSlipInput, width: 32 | 48): string[] {
  return formatOrderSlipRows(o, width).map((r) => r.text);
}

/** A table's bill before payment. It is not a receipt: nothing is sold yet. */
export interface BillInput {
  businessName: string;
  tableName: string;
  at: string;
  lines: Array<{ name: string; qty: number; grossSen: Sen; addons?: string[] }>;
  discountSen: Sen;
  serviceChargeSen: Sen;
  sstSen: Sen;
  totalSen: Sen;
}

export function formatBillRows(b: BillInput, width: 32 | 48): ReceiptRow[] {
  const rule = '-'.repeat(width);
  const out: ReceiptRow[] = [];
  const plain = (...lines: string[]): void => {
    for (const text of lines) out.push({ text });
  };
  const bold = (lines: string[]): void => {
    for (const text of lines) out.push({ text, bold: true });
  };
  const money = (label: string, sen: Sen): string => {
    const value = formatRM(sen);
    return `${label.slice(0, width - value.length - 1).padEnd(width - value.length)}${value}`;
  };
  bold(centre(b.businessName, width));
  bold(centre('BILL - NOT A RECEIPT', width));
  bold(centre(`Table ${b.tableName}`, width));
  plain(formatDateTimeDMY(b.at), rule);
  for (const l of b.lines) {
    plain(...wrapWords(`${l.qty}x ${l.name}`, width));
    for (const a of l.addons ?? []) plain(...wrapWords(`+ ${a}`, width - 2).map((t) => `  ${t}`));
    plain(money('', l.grossSen));
  }
  plain(rule);
  if (b.discountSen > 0) plain(money('Discount', -b.discountSen));
  if (b.serviceChargeSen > 0) plain(money('Service charge', b.serviceChargeSen));
  if (b.sstSen > 0) plain(money('SST', b.sstSen));
  bold([money('TOTAL', b.totalSen)]);
  plain(...centre('Please pay at the counter', width));
  return out;
}
