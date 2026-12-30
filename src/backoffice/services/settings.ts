import { formatReceipt, legacyNameOf, percentOf, roundCash, activePaymentTypes, ORDER_TYPES, type OrderType, QR_MAX_BYTES, type PaymentType, type ReceiptInput } from '../../domain';
import { ValidationError } from '../../counter/services/errors';
import { GatewayError, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { assertUnchanged, snapshot } from './unchanged';

export interface BusinessSettings {
  businessName: string;
  ssmNo: string;
  address: string;
  phone: string;
  footerMessage: string;
  sst: { enabled: boolean; rateBp: number; sstNo: string };
  receiptWidth: 32 | 48;
  /** Show the item's second-language name under its name on the counter tiles and the receipt. */
  showNameAlt: boolean;
  /** Public URL of the receipt logo (product-photos bucket, the shop's folder), or null. */
  receiptLogoUrl: string | null;
  /** Text or URL printed as a QR code at the foot of the receipt. Empty = none. */
  receiptQrText: string;
  /** These values as loaded, so saving an old form cannot undo a newer change. */
  was?: string;
}

/** `sendTime` is 'HH:MM' in Malaysia time. The daily report email reads this. */
export interface ReportSettings {
  emails: string[];
  sendTime: string;
}

export const DEFAULT_SEND_TIME = '21:30';
export const MAX_REPORT_EMAILS = 10;
const MAX_FOOTER_LINES = 2;

const SETTINGS_ID = 'settings';
const REPORT_ID = 'report';
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SEND_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

const DEFAULT_BUSINESS: BusinessSettings = {
  businessName: '',
  ssmNo: '',
  address: '',
  phone: '',
  footerMessage: '',
  sst: { enabled: false, rateBp: 600, sstNo: '' },
  receiptWidth: 32,
  showNameAlt: false,
  receiptLogoUrl: null,
  receiptQrText: '',
};

function businessFromRow(r: Row): BusinessSettings {
  return {
    businessName: String(r.business_name ?? ''),
    ssmNo: String(r.ssm_no ?? ''),
    address: String(r.address ?? ''),
    phone: String(r.phone ?? ''),
    footerMessage: String(r.footer_message ?? ''),
    sst: { enabled: r.sst_enabled === true, rateBp: Number(r.sst_rate_bp ?? 0), sstNo: String(r.sst_no ?? '') },
    receiptWidth: r.receipt_width === 48 ? 48 : 32,
    showNameAlt: r.show_name_alt === true,
    receiptLogoUrl: typeof r.receipt_logo_url === 'string' && r.receipt_logo_url !== '' ? r.receipt_logo_url : null,
    receiptQrText: String(r.receipt_qr_text ?? ''),
  };
}

const loadedBusiness = (r: Row | undefined): BusinessSettings => {
  const b = r ? businessFromRow(r) : { ...DEFAULT_BUSINESS, sst: { ...DEFAULT_BUSINESS.sst } };
  return { ...b, was: snapshot(b) };
};

async function settingsRowOf(deps: BoDeps): Promise<Row | undefined> {
  const [row] = await deps.gw.select('settings', { filters: [{ col: 'id', op: 'eq', value: SETTINGS_ID }], limit: 1 });
  return row;
}

function reportFromRow(r: Row): ReportSettings {
  return { emails: Array.isArray(r.emails) ? (r.emails as string[]) : [], sendTime: String(r.send_time ?? DEFAULT_SEND_TIME) };
}

/** What a receipt prints about the shop, for someone whose role may see sales but not Settings. Empty before it is set up. */
export async function loadShopHeader(deps: BoDeps): Promise<Row> {
  return (await deps.gw.rpc<Row | null>('bo_shop_header')) ?? {};
}

/** Both sections. The report row is created with its defaults the first time it is missing. */
export async function loadSettings(deps: BoDeps): Promise<{ business: BusinessSettings; report: ReportSettings }> {
  const [[settingsRow], reportRows] = await Promise.all([
    deps.gw.select('settings', { filters: [{ col: 'id', op: 'eq', value: SETTINGS_ID }], limit: 1 }),
    deps.gw.select('report_settings', { filters: [{ col: 'id', op: 'eq', value: REPORT_ID }], limit: 1 }),
  ]);
  let [reportRow] = reportRows;
  if (!reportRow) {
    // A plain insert: an upsert would wipe addresses saved by another tab between our select and write.
    try {
      [reportRow] = await deps.gw.insert('report_settings', [
        { id: REPORT_ID, emails: [], send_time: DEFAULT_SEND_TIME, updated_at: deps.now().toISOString() },
      ]);
    } catch (e) {
      if (!(e instanceof GatewayError && e.kind === 'constraint')) throw e;
      [reportRow] = await deps.gw.select('report_settings', { filters: [{ col: 'id', op: 'eq', value: REPORT_ID }], limit: 1 });
    }
  }
  return {
    business: loadedBusiness(settingsRow),
    report: reportFromRow(reportRow ?? { emails: [], send_time: DEFAULT_SEND_TIME }),
  };
}

/** What settings.receipt_logo_url may hold: the object path of a PNG in a shop's own folder of the photos bucket. */
export const LOGO_PATH = /^[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,80}\.png$/;

export async function saveBusiness(deps: BoDeps, s: BusinessSettings): Promise<BusinessSettings> {
  const businessName = s.businessName.trim();
  if (businessName === '') throw new ValidationError('Enter the business name');
  const { rateBp } = s.sst;
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10000) {
    throw new ValidationError('The SST rate must be between 0% and 100%');
  }
  if (s.receiptWidth !== 32 && s.receiptWidth !== 48) throw new ValidationError('Receipt width must be 32 or 48');
  const qr = s.receiptQrText.trim();
  if (new TextEncoder().encode(qr).length > QR_MAX_BYTES) throw new ValidationError(`The QR text can be at most ${QR_MAX_BYTES} characters`);
  const logo = s.receiptLogoUrl === null || s.receiptLogoUrl.trim() === '' ? null : s.receiptLogoUrl.trim();
  if (logo !== null && !LOGO_PATH.test(logo)) throw new ValidationError('The logo must be an image uploaded from this screen');
  if (s.was !== undefined) {
    const { was: _was, ...now } = loadedBusiness(await settingsRowOf(deps));
    const { was: _mine, ...saving } = loadedBusiness({
      business_name: businessName, ssm_no: s.ssmNo.trim(), address: s.address.trim(), phone: s.phone.trim(), footer_message: s.footerMessage.trim(),
      sst_enabled: s.sst.enabled, sst_rate_bp: rateBp, sst_no: s.sst.sstNo.trim(), receipt_width: s.receiptWidth,
      show_name_alt: s.showNameAlt, receipt_logo_url: logo, receipt_qr_text: qr,
    });
    assertUnchanged(s.was, now, saving);
  }
  const [saved] = await deps.gw.upsert(
    'settings',
    [
      {
        id: SETTINGS_ID,
        business_name: businessName,
        ssm_no: s.ssmNo.trim(),
        address: s.address.trim(),
        phone: s.phone.trim(),
        footer_message: s.footerMessage.trim(),
        sst_enabled: s.sst.enabled,
        sst_rate_bp: rateBp,
        sst_no: s.sst.sstNo.trim(),
        receipt_width: s.receiptWidth,
        show_name_alt: s.showNameAlt,
        receipt_logo_url: logo,
        receipt_qr_text: qr,
        updated_at: deps.now().toISOString(),
      },
    ],
    'shop_id',
  );
  return loadedBusiness(saved);
}

export interface ClosedDays {
  /** 0 = Sunday .. 6 = Saturday, sorted, no repeats. */
  closedWeekdays: number[];
  /** `YYYY-MM-DD`, sorted, no repeats. */
  holidays: string[];
}

/** A `YYYY-MM-DD` string that is a real calendar day (not 2026-02-30). */
export function isIsoDay(s: string): boolean {
  if (!ISO_DAY.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** A stored calendar date as `YYYY-MM-DD`; a driver that hands back a Date is read by its UTC day. */
const dayText = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 10) : v instanceof Date ? v.toISOString().slice(0, 10) : '');

const sortedUnique = <T extends string | number>(xs: T[]): T[] =>
  [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export async function loadClosedDays(deps: BoDeps): Promise<ClosedDays> {
  const [row] = await deps.gw.select('settings', { filters: [{ col: 'id', op: 'eq', value: SETTINGS_ID }], limit: 1 });
  const weekdays = Array.isArray(row?.closed_weekdays) ? (row.closed_weekdays as unknown[]).map(Number) : [];
  const holidays = Array.isArray(row?.holidays) ? (row.holidays as unknown[]).map(dayText).filter((d) => d !== '') : [];
  return { closedWeekdays: sortedUnique(weekdays), holidays: sortedUnique(holidays) };
}

/** Replaces the shop's closed weekdays and closed dates. Tablets pick them up on their next sync. */
export async function saveClosedDays(deps: BoDeps, c: ClosedDays, was?: ClosedDays): Promise<void> {
  const weekdays = Array.isArray(c.closedWeekdays) ? c.closedWeekdays : [];
  if (weekdays.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) throw new ValidationError('A closed weekday must be Monday to Sunday');
  const days = Array.isArray(c.holidays) ? c.holidays : [];
  const bad = days.find((d) => !isIsoDay(d));
  if (bad !== undefined) throw new ValidationError(`"${bad}" is not a real date; enter it as YYYY-MM-DD`);
  if (was) assertUnchanged(snapshot(was), await loadClosedDays(deps), { closedWeekdays: sortedUnique(weekdays), holidays: sortedUnique(days) });
  await deps.gw.upsert(
    'settings',
    [{ id: SETTINGS_ID, closed_weekdays: sortedUnique(weekdays), holidays: sortedUnique(days), updated_at: deps.now().toISOString() }],
    'shop_id',
  );
}

export interface OrderSettings {
  /** The order types switched on; at least one. Only takeaway = the counter shows no choice. */
  orderTypes: OrderType[];
  /** 0 = no service charge. */
  serviceChargeBp: number;
  serviceChargeOrderTypes: OrderType[];
  sstOnServiceCharge: boolean;
}

/** A stored list, in the fixed order, unknown values dropped. */
const orderTypeList = (v: unknown, fallback: OrderType[]): OrderType[] =>
  Array.isArray(v) ? ORDER_TYPES.filter((t) => v.includes(t)) : fallback;

export async function loadOrderSettings(deps: BoDeps): Promise<OrderSettings> {
  const [row] = await deps.gw.select('settings', { filters: [{ col: 'id', op: 'eq', value: SETTINGS_ID }], limit: 1 });
  return {
    orderTypes: orderTypeList(row?.order_types, ['takeaway']),
    serviceChargeBp: Number(row?.service_charge_bp ?? 0),
    serviceChargeOrderTypes: orderTypeList(row?.service_charge_order_types, ['dine_in']),
    sstOnServiceCharge: row?.sst_on_service_charge === true,
  };
}

/** Tablets pick the change up on their next sync. */
export async function saveOrderSettings(deps: BoDeps, o: OrderSettings, was?: OrderSettings): Promise<void> {
  const types = orderTypeList(o.orderTypes, []);
  if (types.length === 0) throw new ValidationError('Switch on at least one order type');
  const bp = o.serviceChargeBp;
  if (!Number.isInteger(bp) || bp < 0 || bp > 10000) throw new ValidationError('The service charge must be between 0% and 100%');
  if (was) {
    assertUnchanged(snapshot(was), await loadOrderSettings(deps), {
      orderTypes: types, serviceChargeBp: bp, serviceChargeOrderTypes: orderTypeList(o.serviceChargeOrderTypes, []), sstOnServiceCharge: o.sstOnServiceCharge,
    });
  }
  await deps.gw.upsert(
    'settings',
    [
      {
        id: SETTINGS_ID,
        order_types: types,
        service_charge_bp: bp,
        service_charge_order_types: orderTypeList(o.serviceChargeOrderTypes, []),
        sst_on_service_charge: o.sstOnServiceCharge,
        updated_at: deps.now().toISOString(),
      },
    ],
    'shop_id',
  );
}

/** Trimmed, lower-cased, de-duplicated; one entry may hold several addresses separated by commas or semicolons. */
function cleanEmails(entries: string[]): string[] {
  const out: string[] = [];
  for (const e of entries.flatMap((x) => x.split(/[,;]/))) {
    const a = e.trim().toLowerCase();
    if (a !== '' && !out.includes(a)) out.push(a);
  }
  return out;
}

const comparable = (r: ReportSettings): ReportSettings => ({ emails: cleanEmails(r.emails), sendTime: r.sendTime });

export async function saveReport(deps: BoDeps, r: ReportSettings, was?: ReportSettings): Promise<void> {
  const emails = cleanEmails(r.emails);
  const bad = emails.find((e) => !EMAIL.test(e));
  if (bad !== undefined) throw new ValidationError(`"${bad}" is not a valid email address`);
  if (emails.length > MAX_REPORT_EMAILS) throw new ValidationError(`Use at most ${MAX_REPORT_EMAILS} email addresses`);
  const sendTime = r.sendTime.trim();
  if (!SEND_TIME.test(sendTime)) throw new ValidationError('Enter the send time as HH:MM, for example 21:30');
  if (was) assertUnchanged(snapshot(comparable(was)), comparable((await loadSettings(deps)).report), { emails, sendTime });
  await deps.gw.upsert(
    'report_settings',
    [{ id: REPORT_ID, emails, send_time: sendTime, updated_at: deps.now().toISOString() }],
    'shop_id',
  );
}

/** Lines the footer needs at the chosen width (the formatter cuts it into width-sized pieces). */
const footerLines = (s: BusinessSettings): number => Math.max(1, Math.ceil(s.footerMessage.trim().length / s.receiptWidth));

/** Things worth a second look that never block a save. */
export function receiptWarnings(s: BusinessSettings): string[] {
  const out: string[] = [];
  if (s.sst.enabled && s.sst.sstNo.trim() === '') {
    out.push('SST is on but there is no SST number. Receipts will print without one.');
  }
  if (footerLines(s) > MAX_FOOTER_LINES) {
    out.push(`The footer message is longer than ${MAX_FOOTER_LINES} lines at this receipt width. Shorten it to keep receipts short.`);
  }
  return out;
}

/** The fixed sale the preview prints: two croissants and a set, so SST, rounding and tender all show. */
const SAMPLE_LINES = [
  { name: 'Butter Croissant', qty: 2, grossSen: 900, discountSen: 0, nameAlt: '牛角包' },
  { name: 'Kaya Toast Set', qty: 1, grossSen: 750, discountSen: 0, nameAlt: '咖椰吐司套餐' },
];

/**
 * The receipt the counter would print for a sample sale, through the same `formatReceipt` the
 * tablet uses, so the owner sees exactly what customers will get. Tolerates half-typed settings.
 */
export function sampleReceipt(s: BusinessSettings, now: Date, types: readonly PaymentType[] = []): string[] {
  const type = activePaymentTypes(types.filter((t) => t.kind !== 'store_credit'))[0];
  const method = type?.id ?? 'cash';
  const subtotalSen = SAMPLE_LINES.reduce((n, l) => n + l.grossSen, 0);
  const sstOn = s.sst.enabled;
  const rate = Number.isInteger(s.sst.rateBp) && s.sst.rateBp >= 0 ? s.sst.rateBp : 0;
  const sstSen = sstOn ? percentOf(subtotalSen, rate) : 0;
  const exact = subtotalSen + sstSen;
  const cash = (type?.kind ?? 'cash') === 'cash';
  const rounded = cash ? roundCash(exact) : { roundedSen: exact, adjustmentSen: 0 };
  const sstNo = s.sst.sstNo.trim();
  const input: ReceiptInput = {
    businessName: s.businessName,
    ssmNo: s.ssmNo,
    address: s.address,
    phone: s.phone,
    sstNo: sstOn && sstNo !== '' ? sstNo : null,
    footerMessage: s.footerMessage,
    receiptNo: 'T1-000123',
    createdAt: now.toISOString(),
    staffName: 'Aina',
    paymentMethod: method,
    paymentName: type?.name ?? legacyNameOf(method),
    paymentKind: type?.kind ?? 'cash',
    lines: s.showNameAlt ? SAMPLE_LINES : SAMPLE_LINES.map(({ nameAlt: _alt, ...l }) => l),
    logo: s.receiptLogoUrl !== null,
    qrText: s.receiptQrText.trim(),
    subtotalSen,
    discountSen: 0,
    sstSen,
    roundingAdjustmentSen: rounded.adjustmentSen,
    totalSen: rounded.roundedSen,
    tenderedSen: cash ? 2000 : null,
    changeSen: cash ? 2000 - rounded.roundedSen : null,
    isReprint: false,
  };
  return formatReceipt(input, s.receiptWidth === 48 ? 48 : 32);
}

/** The report addresses that still have to confirm before they get reports (hosted: addresses outside the shop). */
export async function waitingRecipients(deps: BoDeps): Promise<string[]> {
  const r = await deps.gw.rpc<Array<{ email?: unknown; status?: unknown }> | null>('bo_report_recipients');
  return (Array.isArray(r) ? r : []).filter((x) => x.status === 'waiting').map((x) => String(x.email));
}
