// The pure report builder: turns a snapshot from report_snapshot into the formatted model that
// the email renderers and the workbook read. Money is formatted here and nowhere else.
import { formatRM } from '../../../../src/domain/money.ts';
import { sha256Hex } from '../bytes.ts';
import { formatDateDMY, toMyt } from '../../../../src/domain/time.ts';
import type { ReportModel, ReportSnapshot, ShiftLine } from './types.ts';

/** A tablet sync older than this at send time makes the report "incomplete". */
export const STALE_AFTER_MINUTES = 60;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STOCK_IN_TYPE: Record<string, string> = { supplier_in: 'supplier', baked_in: 'baked' };

type Row = { label: string; value: string };

const pad = (n: number): string => String(n).padStart(2, '0');
const units = (n: number): string => `${n} ${n === 1 ? 'unit' : 'units'}`;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function dateParts(dateISO: string): { weekday: string; day: number; month: string; year: number } {
  const [y, m, d] = dateISO.split('-').map(Number) as [number, number, number];
  return { weekday: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!, day: d, month: MONTHS[m - 1]!, year: y };
}

function titleFor(dateISO: string): string {
  const p = dateParts(dateISO);
  return `Daily report - ${p.weekday} ${p.day} ${p.month} ${p.year}`;
}

function syncNoteFor(reportedAt: Date): string {
  const myt = toMyt(reportedAt);
  const p = dateParts(myt.dateISO);
  return `Data last synced at ${pad(Math.floor(myt.minutes / 60))}:${pad(myt.minutes % 60)}, ${p.day} ${p.month} ${p.year} (MYT)`;
}

// The names the report used before shops could name their payment types.
const LEGACY_METHOD_LABELS: Record<string, string> = { cash: 'Cash', duitnow: 'DuitNow', tng: 'E-wallet', card: 'Card', deposit: 'Deposit' };

/** One row per payment type, by the shop's own name. A type with no money moved shows only if it is one of the original four. */
function paymentRows(s: ReportSnapshot): Row[] {
  const bm = s.summary.byMethod;
  const names = new Map((s.paymentTypes ?? []).map((t) => [t.id, t.name]));
  const order = [...(s.paymentTypes ?? []).map((t) => t.id), ...Object.keys(bm).filter((id) => !names.has(id))];
  return order
    .filter((id) => bm[id] !== undefined)
    .filter((id) => id in LEGACY_METHOD_LABELS || bm[id]!.salesSen !== 0 || bm[id]!.refundsSen !== 0)
    .map((id) => ({ label: names.get(id) ?? LEGACY_METHOD_LABELS[id] ?? id, value: formatRM(bm[id]!.salesSen - bm[id]!.refundsSen) }));
}

/** Who opened it and on which tablet. */
const shiftName = (sh: ReportSnapshot['shifts'][number]): string => (sh.deviceId ? `${sh.openedBy}, ${sh.deviceId}` : sh.openedBy);

function shiftRows(s: ReportSnapshot): ReportModel['sections'][number] {
  if (s.shifts.length === 0) return { heading: 'Cash shifts', rows: [], note: 'No shifts today' };
  const rows: Row[] = [];
  let counted = 0;
  let expected = 0;
  let totals = 0;
  s.shifts.forEach((sh, i) => {
    const p = `Shift ${i + 1} (${shiftName(sh)}): `;
    const open = sh.closedAt === null;
    rows.push({ label: `${p}opening float`, value: formatRM(sh.openingFloatSen) });
    rows.push({ label: `${p}cash in`, value: formatRM(sh.cashInSen) });
    rows.push({ label: `${p}cash out`, value: formatRM(sh.cashOutSen) });
    rows.push({ label: `${p}counted`, value: open ? 'Still open' : sh.countedCashSen === null ? 'n/a' : formatRM(sh.countedCashSen) });
    rows.push({ label: `${p}expected`, value: sh.expectedCashSen === null ? 'n/a' : formatRM(sh.expectedCashSen) });
    if (sh.countedCashSen !== null && sh.expectedCashSen !== null) {
      rows.push({ label: `${p}difference`, value: formatRM(sh.countedCashSen - sh.expectedCashSen) });
      counted += sh.countedCashSen;
      expected += sh.expectedCashSen;
      totals += 1;
    } else {
      rows.push({ label: `${p}difference`, value: 'n/a' });
    }
  });
  if (totals > 0) {
    rows.push({ label: 'All shifts: counted', value: formatRM(counted) });
    rows.push({ label: 'All shifts: expected', value: formatRM(expected) });
    rows.push({ label: 'All shifts: difference', value: formatRM(counted - expected) });
  }
  return { heading: 'Cash shifts', rows };
}

const hhmm = (iso: string): string => {
  const m = toMyt(new Date(iso)).minutes;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};

function shiftLines(s: ReportSnapshot): ShiftLine[] {
  return s.shifts.map((sh) => {
    const open = sh.closedAt === null;
    const known = sh.countedCashSen !== null && sh.expectedCashSen !== null;
    return {
      name: shiftName(sh),
      opened: hhmm(sh.openedAt),
      closed: open ? 'Open' : hhmm(sh.closedAt!),
      float: formatRM(sh.openingFloatSen),
      cashIn: formatRM(sh.cashInSen),
      cashOut: formatRM(sh.cashOutSen),
      expected: sh.expectedCashSen === null ? 'n/a' : formatRM(sh.expectedCashSen),
      counted: open ? 'Still open' : sh.countedCashSen === null ? 'n/a' : formatRM(sh.countedCashSen),
      difference: known ? formatRM(sh.countedCashSen! - sh.expectedCashSen!) : 'n/a',
    };
  });
}

function warningsFor(s: ReportSnapshot, now: Date, staleAfterMinutes: number): { warnings: string[]; syncNote: string | null } {
  const warnings: string[] = [];
  let syncNote: string | null = null;

  for (const sh of s.shifts) {
    if (sh.closedAt === null) {
      warnings.push(`A shift is still open (opened by ${sh.openedBy}${sh.deviceId ? ` on ${sh.deviceId}` : ''}), so its cash has not been counted.`);
    }
  }
  if (s.openShift && !s.shifts.some((sh) => sh.closedAt === null)) {
    warnings.push('A shift is still open, so its cash has not been counted.');
  }
  for (const d of s.devices) {
    if (d.pendingActions > 0) {
      warnings.push(`Tablet ${d.deviceId} has ${plural(d.pendingActions, 'action', 'actions')} that ${d.pendingActions === 1 ? 'is' : 'are'} not synced yet, so the report may be missing sales.`);
    }
    if (d.problems > 0) {
      warnings.push(`Tablet ${d.deviceId} reports ${plural(d.problems, 'sync problem', 'sync problems')} that need${d.problems === 1 ? 's' : ''} attention.`);
    }
  }
  if (s.devices.length === 0) {
    warnings.push('No tablet has reported a sync yet, so these figures cannot be confirmed as complete.');
  } else {
    const newest = Math.max(...s.devices.map((d) => Date.parse(d.reportedAt)));
    const ageMinutes = (now.getTime() - newest) / 60_000;
    if (!(ageMinutes <= staleAfterMinutes)) {
      warnings.push(`The newest tablet sync is more than ${staleAfterMinutes} minutes old, so recent sales may be missing.`);
      if (Number.isFinite(newest)) syncNote = syncNoteFor(new Date(newest));
    }
  }
  return { warnings, syncNote };
}

const bad = (path: string, what: string): never => {
  throw new Error(`Bad report snapshot: ${path} ${what}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function needInt(o: Record<string, unknown>, key: string, path: string): void {
  if (!Number.isInteger(o[key])) bad(`${path}.${key}`, 'is missing or not a whole number');
}
function needObj(o: Record<string, unknown>, key: string, path: string): Record<string, unknown> {
  const v = o[key];
  return isObj(v) ? v : bad(`${path}.${key}`.replace(/^\./, ''), 'is missing');
}
function needList(o: Record<string, unknown>, key: string, path: string): unknown[] {
  const v = o[key];
  return Array.isArray(v) ? v : bad(`${path}.${key}`.replace(/^\./, ''), 'is missing or not a list');
}

/**
 * Fails loudly on a snapshot that is not the shape report_snapshot returns, so a missing figure is a
 * clear error and a failed run, never "NaN" or "undefined" in an email the owner reads.
 */
export function assertSnapshot(s: unknown): asserts s is ReportSnapshot {
  if (!isObj(s)) return bad('snapshot', 'is not an object');
  const biz = needObj(s, 'business', '');
  if (typeof biz.sstEnabled !== 'boolean') bad('business.sstEnabled', 'is missing or not true/false');
  const sum = needObj(s, 'summary', '');
  for (const k of [
    'salesSen', 'salesCount', 'refundsSen', 'refundsCount', 'netSen', 'revenueSen', 'costSen', 'profitSen',
    'sstSen', 'roundingSen', 'promotionDiscountSen', 'voucherDiscountSen', 'manualDiscountSen',
  ]) needInt(sum, k, 'summary');
  const by = needObj(sum, 'byMethod', 'summary');
  if (Object.keys(by).length === 0) bad('summary.byMethod', 'has no payment types');
  for (const m of Object.keys(by)) {
    const x = needObj(by, m, 'summary.byMethod');
    needInt(x, 'salesSen', `summary.byMethod.${m}`);
    needInt(x, 'refundsSen', `summary.byMethod.${m}`);
  }
  const pre = needObj(s, 'preorders', '');
  for (const k of ['takenCount', 'takenSen', 'collectedCount', 'cancelledCount']) needInt(pre, k, 'preorders');
  needList(s, 'topItems', '');
  needList(s, 'manualDiscounts', '');
  needList(s, 'devices', '');
  needList(s, 'shifts', '').forEach((sh, i) => {
    if (!isObj(sh)) return bad(`shifts[${i}]`, 'is not an object');
    for (const k of ['openingFloatSen', 'cashInSen', 'cashOutSen']) needInt(sh, k, `shifts[${i}]`);
    for (const k of ['expectedCashSen', 'countedCashSen']) {
      if (sh[k] !== null && !Number.isInteger(sh[k])) bad(`shifts[${i}].${k}`, 'is missing or not a whole number');
    }
  });
  const stock = needObj(s, 'stock', '');
  for (const k of ['wastage', 'markdowns', 'stockIns', 'low', 'negative']) needList(stock, k, 'stock');
  const detail = needObj(s, 'detail', '');
  for (const k of ['saleLines', 'payments', 'stockMovements']) needList(detail, k, 'detail');
}

type Section = ReportModel['sections'][number];

const sectionWithNote = (heading: string, rows: Row[], note: string): Section =>
  rows.length > 0 ? { heading, rows } : { heading, rows, note };

function salesSection(m: ReportSnapshot['summary']): Section {
  const sales: Section = {
    heading: 'Sales',
    rows: [
      { label: 'Total sales', value: formatRM(m.salesSen) },
      { label: 'Transactions', value: String(m.salesCount) },
      { label: 'Refunds', value: `${formatRM(m.refundsSen)} (${m.refundsCount})` },
      { label: 'Net sales', value: formatRM(m.netSen) },
      { label: 'Profit', value: formatRM(m.profitSen) },
    ],
  };
  if (m.salesCount === 0) sales.note = 'No sales today';
  return sales;
}

/** More than one outlet: the one daily report also splits the day's sales by outlet (a single-outlet shop's report is unchanged). */
function outletSections(s: ReportSnapshot): Section[] {
  if (!Array.isArray(s.outlets) || s.outlets.length <= 1) return [];
  return [{
    heading: 'Sales by outlet',
    rows: s.outlets.map((o) => ({
      label: o.name,
      value:
        `${formatRM(o.summary.salesSen)} (${o.summary.salesCount}), net ${formatRM(o.summary.netSen)}` +
        (o.summary.serviceChargeSen ? `, service charge ${formatRM(o.summary.serviceChargeSen)}` : ''),
    })),
  }];
}

function discountSection(s: ReportSnapshot): Section {
  const m = s.summary;
  return {
    heading: 'Discounts',
    rows: [
      { label: 'Promotion discounts', value: formatRM(m.promotionDiscountSen) },
      { label: 'Voucher discounts', value: formatRM(m.voucherDiscountSen) },
      { label: 'Manual discounts', value: formatRM(m.manualDiscountSen) },
      ...s.manualDiscounts.map((d) => ({
        label: `Manual discount ${d.receiptNo}`,
        value: d.reasons.length > 0 ? `${formatRM(d.sen)} (${d.reasons.join('; ')})` : formatRM(d.sen),
      })),
    ],
  };
}

function taxSection(s: ReportSnapshot): Section {
  const m = s.summary;
  const rows: Row[] = [];
  // Shown whenever SST is on, even at zero, so a missing row never reads as "SST was not charged".
  if (s.business.sstEnabled || m.sstSen !== 0) rows.push({ label: 'SST', value: formatRM(m.sstSen) });
  if (m.serviceChargeSen) rows.push({ label: 'Service charge', value: formatRM(m.serviceChargeSen) });
  rows.push({ label: 'Rounding', value: formatRM(m.roundingSen) });
  return { heading: 'Tax and rounding', rows };
}

/** Only on a day a deposit moved or is held. Deposits are not in the sales figures. */
function depositSections(s: ReportSnapshot): Section[] {
  if (!s.deposits) return [];
  return [{
    heading: 'Reservation deposits (not sales)',
    rows: [
      { label: 'Taken', value: formatRM(s.deposits.takenSen) },
      { label: 'Used on bills', value: formatRM(s.deposits.appliedSen) },
      { label: 'Refunded', value: formatRM(s.deposits.refundedSen) },
      { label: 'Kept (other income)', value: formatRM(s.deposits.forfeitedSen) },
      { label: 'Still held', value: formatRM(s.deposits.heldSen) },
    ],
  }];
}

function wastageSection(wasted: ReportSnapshot['stock']['wastage']): Section {
  const rows = wasted.map((w) => ({
    label: w.reason ? `${w.item} (${w.reason})` : w.item,
    value: `${units(w.qty)}, ${formatRM(w.costSen)}`,
  }));
  if (wasted.length === 0) return { heading: 'Wastage', rows, note: 'No wastage today' };
  rows.push({ label: 'Total wastage', value: formatRM(wasted.reduce((a, w) => a + w.costSen, 0)) });
  return { heading: 'Wastage', rows };
}

export function buildReport(
  s: ReportSnapshot,
  // `test` is accepted for the callers' symmetry with subjectFor: a test report is built exactly like a real one.
  opts: { now: Date; staleAfterMinutes?: number; test?: boolean },
): ReportModel {
  assertSnapshot(s);
  const m = s.summary;
  const { warnings, syncNote } = warningsFor(s, opts.now, opts.staleAfterMinutes ?? STALE_AFTER_MINUTES);

  const sections: Section[] = [
    salesSection(m),
    ...outletSections(s),
    { heading: 'Payments (net of refunds)', rows: paymentRows(s) },
    discountSection(s),
    taxSection(s),
    ...depositSections(s),
    sectionWithNote(
      'Top items',
      s.topItems.map((t) => ({ label: t.name, value: `${t.qty} sold, ${formatRM(t.netSen)}` })),
      'No sales today',
    ),
    {
      heading: 'Pre-orders',
      rows: [
        { label: 'Taken', value: `${s.preorders.takenCount} (${formatRM(s.preorders.takenSen)})` },
        { label: 'Collected', value: String(s.preorders.collectedCount) },
        { label: 'Cancelled', value: String(s.preorders.cancelledCount) },
      ],
    },
    shiftRows(s),
    wastageSection(s.stock.wastage),
    sectionWithNote(
      'Mark-downs',
      s.stock.markdowns.map((x) => ({ label: x.item, value: units(x.qty) })),
      'No mark-downs today',
    ),
    sectionWithNote(
      'Stock in',
      s.stock.stockIns.map((x) => ({
        label: `${x.item} (${STOCK_IN_TYPE[x.type] ?? x.type})`,
        value: `${units(x.qty)}, ${formatRM(x.costSen)}`,
      })),
      'No stock received today',
    ),
    sectionWithNote(
      'Low stock',
      s.stock.low.map((x) => ({ label: x.item, value: `${x.available} left (alert at ${x.threshold})` })),
      'No items are low',
    ),
    sectionWithNote(
      'Negative stock',
      s.stock.negative.map((x) => ({ label: x.item, value: String(x.onHand) })),
      'No items are below zero',
    ),
  ];

  return {
    date: s.date,
    title: titleFor(s.date),
    businessName: s.business.name,
    kpis: [
      { label: 'Total sales', value: formatRM(m.salesSen) },
      { label: 'Transactions', value: String(m.salesCount) },
      { label: 'Refunds', value: formatRM(m.refundsSen) },
      { label: 'Net sales', value: formatRM(m.netSen) },
      { label: 'Profit', value: formatRM(m.profitSen) },
    ],
    sections,
    shifts: shiftLines(s),
    warnings,
    syncNote,
    delivery: warnings.length > 0 ? 'incomplete' : 'sent',
  };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * SHA-256 (hex) of a canonical JSON of the snapshot without `generatedAt`, `devices` and the live
 * low/negative stock: the day's figures and detail rows only, so a tablet heartbeat, a re-run or
 * tomorrow's stock movements never look like new data.
 */
export async function fingerprint(s: ReportSnapshot): Promise<string> {
  // The live low and negative stock lists describe the shelf right now, not the day, so they stay out.
  const { generatedAt: _generatedAt, devices: _devices, stock, ...rest } = s;
  const { low: _low, negative: _negative, ...dayStock } = stock;
  return sha256Hex(canonical({ ...rest, stock: dayStock }));
}

export function subjectFor(m: ReportModel, o: { version: number; test: boolean }): string {
  const lead = o.version > 1 ? 'Updated report' : 'Daily report';
  const name = m.businessName.trim();
  return `${o.test ? '[TEST] ' : ''}${lead} ${formatDateDMY(m.date)}${name ? ` - ${name}` : ''}`;
}
