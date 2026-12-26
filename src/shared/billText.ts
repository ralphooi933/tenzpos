/*
 * Reads what it can from the text of a photographed Malaysian bill or receipt (English and Malay). The text comes from a
 * stranger's paper through a text reader that makes mistakes, so nothing here is trusted: every value is checked, capped and
 * only suggested, and when two readings are possible the field is left empty.
 */

export interface KnownSupplier { id: string; name: string }

export interface BillGuess {
  /** A known supplier named on the paper. */
  supplierId?: string;
  /** Otherwise the business name at the top, when one stands out. */
  supplierName?: string;
  number?: string;
  /** ISO yyyy-mm-dd. */
  date?: string;
  totalSen?: number;
  sstSen?: number;
}

export interface ReceiptGuess { payee?: string; date?: string; amountSen?: number }

export interface Reading {
  text: string;
  /** 0 to 100, or null when the reader gives none. */
  confidence: number | null;
}

/** Whether enough text came off the picture to call it readable. */
export function readable({ text, confidence }: Reading): boolean {
  const words = text.split(/\s+/).filter((w) => w.replace(/[^\p{L}\p{N}]/gu, '').length >= 2).length;
  if (words < 5) return false;
  return confidence === null || confidence >= 50 || words >= 25;
}

const MAX_SEN = 100_000_000;

function linesOf(text: string): string[] {
  return text.slice(0, 20_000).split(/\r?\n/)
    // Control and direction-changing characters never reach a form field.
    .map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 300);
}

// ------------------------------------------------------------------------------------------------ money

/** Amounts with sen (1,234.50), or whole ringgit written after RM. Quantities, phone numbers and dates have neither. */
function amounts(line: string): number[] {
  const out: number[] = [];
  const clean = line.replace(/\d+(?:\.\d+)?\s*%/g, ' ').replace(/\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/g, ' ');
  const re = /(?<![\d.,])(?:(?:RM|MYR)\s*)?(-\s*)?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?![\d.,]?\d)|(?:RM|MYR)\s*(\d{1,3}(?:,\d{3})+|\d+)(?![\d.,]*\d)/gi;
  for (const m of clean.matchAll(re)) {
    if (m[1]) continue;
    const sen = m[4] !== undefined ? Number(m[4].replace(/,/g, '')) * 100 : Number(m[2]!.replace(/,/g, '')) * 100 + Number(m[3]);
    if (sen > 0 && sen <= MAX_SEN) out.push(sen);
  }
  return out;
}

const onlyAmount = (line: string) => /^(?:(?:RM|MYR)\s*)?\d[\d,]*\.\d{2}$/i.test(line);

/** The amount on the line, or on the next one when the reader split the two columns. */
function amountAt(lines: string[], i: number): number | undefined {
  const here = amounts(lines[i]!);
  if (here.length) return here[here.length - 1];
  const next = lines[i + 1];
  return next && onlyAmount(next) ? amounts(next)[0] : undefined;
}

const NOT_TOTAL = /sub\s*-?\s*total|subjumlah|jumlah\s*kecil|change|baki|balance|discount|diskaun|saved|saving|jimat|rounding\s*adj|pembundaran|\bqty\b|kuantiti|\bitems?\b|deposit|tender|\bcash\b|tunai|point|mata|(total|jumlah)\s*(sst|gst|tax|cukai|discount|diskaun)|(before|excl\w*|sebelum)\s*(sst|tax|cukai)|taxable/i;
const STRONG_TOTAL = /grand\s*total|jumlah\s*besar|jumlah\s*keseluruhan|total\s*(amount\s*)?(due|payable)|amount\s*(due|payable)|jumlah\s*(perlu\s*)?(di)?bayar(?!an)|jumlah\s*bayaran|nett?\s*total|total\s*sales\s*\(?incl|total\s*\(?incl|rounded\s*total|total\s*rounded/i;
const PAID = /paid|dibayar|bayaran|payment/i;
const WEAK_TOTAL = /\btotal\b|\bjumlah\b|\bamaun\b|\bamount\b/i;

// A total that is not plainly money to pay in ringgit is left empty: a credit note, another currency, brackets or a minus.
// A footer about refunds is neither: "refund" counts only in a heading or an amount line. That is a line starting with it (or
// with one word such as "cash" or "sales" before it), then "receipt", "note", "amount" and so on, and after those only a
// currency, numbers, dates, how it was paid or whose copy it is. A numbered refund receipt may say anything after its number.
// Each character can be matched one way only, so a long line cannot stall the reading.
const REFUND = String.raw`^\W*(?:(?:total|net|sales?|cash|customer|bill|item|full|partial|jumlah|amaun)\W+)?refund(?:ed)?(?![a-z])(?:\W*(?:receipt|note|total|amount|voucher|slip|bill)(?![a-z]))*`;
const REFUND_WORDS = '(?:rm|myr|no|number|customer|merchant|copy|cash|card|tunai|date|tarikh)(?![a-z])';
const REFUND_LINE = new RegExp(String.raw`${REFUND}(?:\W|\d|\b(?:${REFUND_WORDS}|(?!(?:rm|myr|no)(?![a-z]))[a-z]{1,4}(?=-?\d)))*$`, 'i');
const NUMBERED_REFUND = new RegExp(String.raw`${REFUND}\W*(?:no(?![a-z])|number(?![a-z])|#)\W*[a-z]{0,6}-?\d`, 'i');
const CREDIT_NOTE = /credit\s*(note|memo)|nota\s*kredit/i;
const isCredit = (line: string) => CREDIT_NOTE.test(line) || REFUND_LINE.test(line) || NUMBERED_REFUND.test(line);
const OTHER_CURRENCY = /\b(USD|SGD|EUR|GBP|THB|IDR|CNY|RMB|AUD|JPY|HKD|BND|INR|VND)\b|\$|\u20ac|\u00a3|\u00a5/;
const NEGATIVE = /\(\s*(?:(?:RM|MYR)\s*)?\d[\d,]*\.\d{2}\s*\)|\d\.\d{2}\s*-(?!\s*\d)|-\s*(?:(?:RM|MYR)\s*)?\d[\d,]*\.\d{2}|(?:RM|MYR)\s*-\s*\d|\d\.\d{2}\s*CR\b/i;
// Taken off on the way to the total: a minus here says nothing about the total.
const REDUCTION = /discount|diskaun|rounding|pembundaran|saving|saved|jimat/i;

function findTotal(lines: string[]): number | undefined {
  if (lines.some((l) => isCredit(l) || OTHER_CURRENCY.test(l))) return undefined;
  const taxes: number[] = [];
  let negative = false;
  let strong = new Set<number>();
  let weak = new Set<number>();
  let subtotal = 0;
  let cash = 0;
  let change: number | undefined;
  lines.forEach((line, i) => {
    const sen = amountAt(lines, i);
    if (/\bsst\b|\btax\b|\bcukai\b/i.test(line)) taxes.push(...amounts(line));
    if ((STRONG_TOTAL.test(line) || WEAK_TOTAL.test(line)) && !REDUCTION.test(line) && [line, lines[i + 1] ?? ''].some((l, n) => (n === 0 || onlyAmount(l.replace(/[()-]/g, '').trim())) && NEGATIVE.test(l))) {
      negative = true;
    }
    if (/sub\s*-?\s*total|subjumlah|jumlah\s*kecil/i.test(line) && sen) subtotal = Math.max(subtotal, sen);
    if (/\bcash\b|tunai|tender/i.test(line) && !/bill|invoice|sales|bil\b/i.test(line) && sen) cash = sen;
    if (/change|baki(?!\s*(hutang|akaun))/i.test(line) && sen !== undefined) change = sen;
    if (sen === undefined || NOT_TOTAL.test(line)) return;
    if (STRONG_TOTAL.test(line)) strong.add(sen);
    else if (WEAK_TOTAL.test(line) && !PAID.test(line)) weak.add(sen);
  });
  // Cash less change is what was paid: it settles which of several totals is meant.
  const paid = cash && change !== undefined && cash > change ? cash - change : undefined;
  const found = strong.size ? strong : weak;
  if (negative) return undefined;
  if (paid !== undefined && found.has(paid)) return paid;
  if (found.size !== 1) return undefined;
  const [total] = found;
  // A "total" under the subtotal is something else (a tax or a discount total the words did not show).
  if (!strong.size && total! < subtotal) return undefined;
  // The paper disagrees with itself: a plain "total" that is more than rounding away, and no tax accounts for the gap.
  const explained = (w: number) => Math.abs(total! - w) <= 5 || taxes.some((t) => Math.abs(total! - w - t) <= 5);
  if (strong.size && ![...weak].every(explained)) return undefined;
  return total;
}

function findSst(lines: string[], total: number | undefined): number | undefined {
  const found = new Map<string, number>();
  lines.forEach((line, i) => {
    if (!/\bsst\b|sales\s*tax|service\s*tax|\btax\b|\bcukai\b/i.test(line)) return;
    if (/incl|excl|termasuk|sebelum|before|taxable|invoice|invois|\bno\b|reg|\bid\b|daftar|total\s*\(|amount\s*\(|summary|ringkasan/i.test(line)) return;
    const sen = amountAt(lines, i);
    // A summary line may show the taxed amount and then the tax: the smaller of the two is the tax.
    const all = amounts(line);
    const value = all.length > 1 ? Math.min(...all) : sen;
    if (value === undefined) return;
    const kind = /service|perkhidmatan/i.test(line) ? 'service' : /sales|jualan/i.test(line) ? 'sales' : 'tax';
    const had = found.get(kind);
    found.set(kind, had === undefined || had === value ? value : -1);
  });
  const values = [...found.values()];
  if (!values.length || values.some((v) => v < 0)) return undefined;
  // "Tax 1.20" printed again as "SST 1.20" is one tax; sales tax and service tax are two.
  const sst = found.has('tax') && found.size > 1
    ? (new Set(values).size === 1 ? values[0]! : undefined)
    : values.reduce((a, v) => a + v, 0);
  // Malaysian rates are at most 10%: more than a fifth of the total was read from the wrong line.
  return sst !== undefined && total !== undefined && sst * 5 <= total ? sst : undefined;
}

// ------------------------------------------------------------------------------------------------ dates

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, mac: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, aug: 8, ogo: 8, ogs: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dis: 12,
};

function iso(y: number, m: number, d: number): string | undefined {
  const year = y < 100 ? 2000 + y : y;
  const at = new Date(Date.UTC(year, m - 1, d));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return undefined;
  return at.toISOString().slice(0, 10);
}

/** Day first, as Malaysian bills write it. */
function datesIn(line: string): string[] {
  const out: Array<string | undefined> = [];
  for (const m of line.matchAll(/(?<![\d/.-])(\d{4})-(\d{2})-(\d{2})(?![\d/-])/g)) out.push(iso(Number(m[1]), Number(m[2]), Number(m[3])));
  for (const m of line.matchAll(/(?<![\d/.-])(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?![\d/-])/g)) out.push(iso(Number(m[4]), Number(m[3]), Number(m[1])));
  for (const m of line.matchAll(/(?<!\d)(\d{1,2})[\s.-]*(jan|feb|mac|mar|apr|may|mei|jun|jul|aug|ogos|ogs|sep|oct|okt|nov|dec|dis)[a-z]*[\s.,'-]*(\d{4}|\d{2})(?![\d:])/gi)) {
    out.push(iso(Number(m[3]), MONTHS[m[2]!.toLowerCase().slice(0, 3)]!, Number(m[1])));
  }
  return out.filter((d): d is string => d !== undefined);
}

/** The date of the paper: never in the future, never years old, and not the day it must be paid or delivered. */
function findDate(lines: string[], today: string): string | undefined {
  const oldest = `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`;
  const labelled = new Set<string>();
  const any = new Set<string>();
  lines.forEach((line, i) => {
    if (/\bdue\b|tempoh|expir|luput|deliver|hantar|valid|sebelum|print|cetak|period/i.test(line)) return;
    const label = /\bdate\b|tarikh|\btkh\b|dated/i.test(line);
    let dates = datesIn(line);
    if (label && !dates.length && lines[i + 1]) dates = datesIn(lines[i + 1]!);
    for (const d of dates) {
      if (d > today || d < oldest) continue;
      any.add(d);
      if (label) labelled.add(d);
    }
  });
  const found = labelled.size ? labelled : any;
  return found.size === 1 ? [...found][0] : undefined;
}

// ------------------------------------------------------------------------------------------------ number and supplier

function findNumber(lines: string[]): string | undefined {
  const re = /\b(?:tax\s*invoice|invoice|invois|inv|cash\s*bill|bill|bil|receipt|resit)\b\s*(?:(?:no|number|num|nombor)\b\.?|#)?\s*[.:#-]*\s*([A-Z0-9][A-Z0-9/-]{1,29})/i;
  const reversed = /\b(?:no|nombor)\.?\s*(?:invoice|invois|inv|bil|resit)\b\s*[.:#-]*\s*([A-Z0-9][A-Z0-9/-]{1,29})/i;
  const found = new Set<string>();
  for (const line of lines) {
    const value = (reversed.exec(line) ?? re.exec(line))?.[1]?.replace(/[/-]+$/, '');
    // A number has a digit, and is not the date or an amount that happens to follow the word.
    if (!value || !/\d/.test(value) || datesIn(value).length || /^\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?$/.test(value)) continue;
    if (new RegExp(`${value.replace(/[^A-Za-z0-9]/g, '.')}[.,]\\d{2}`).test(line)) continue;
    found.add(value);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

const plain = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** A business name without the words most of them share. */
const core = (name: string) => plain(name).replace(/ (sdn|bhd|enterprise|trading|plt|s b) /g, ' ').replace(/ (sdn|bhd|enterprise|trading|plt|s b) /g, ' ').trim();

/** Where the paper names who it was billed to, the sender's part has ended. */
function heading(lines: string[]): string[] {
  const end = lines.findIndex((l) => /bill\s*to|sold\s*to|deliver\s*to|ship\s*to|kepada|\bto\s*:/i.test(l));
  return lines.slice(0, end < 0 ? lines.length : end);
}

const BUSINESS = /\b(sdn\.?\s*bhd|bhd|enterprise|trading|resources|marketing|supplies|industries|services|kedai|restoran|pasar\s*raya|mart)\b/i;
const OTHERS_AGENT = /\b(dealer|agent|distributor|stockist)\s+(of|for)\b|authori[sz]ed\s+(\w+\s+)?(dealer|agent|distributor)|\b(pengedar|ejen)\s+sah\b/i;

function findSupplier(lines: string[], known: KnownSupplier[]): Pick<BillGuess, 'supplierId' | 'supplierName'> {
  const head = heading(lines);
  // "Authorised dealer of ..." names somebody else, not who sent the paper.
  const own = head.slice(0, 15).map((l) => (OTHERS_AGENT.test(l) ? '' : l));
  const text = plain(own.join(' '));
  // Another business name above the known one heads the paper: the known one is only mentioned.
  const first = own.slice(0, 4).findIndex((l) => BUSINESS.test(l));
  const hits = known.filter((s) => {
    const name = core(s.name);
    if (name.length < 4 || !text.includes(` ${name} `)) return false;
    return first < 0 || plain(own.slice(0, first + 1).join(' ')).includes(` ${name} `);
  });
  // "Ali" inside "Ali Jaya": the longer name is the one on the paper.
  const best = hits.filter((h) => !hits.some((o) => o !== h && core(o.name).length > core(h.name).length && ` ${core(o.name)} `.includes(` ${core(h.name)} `)));
  if (best.length === 1) return { supplierId: best[0]!.id };
  if (best.length > 1) return {};
  const name = head.slice(0, 4).find((l) => BUSINESS.test(l) && !OTHERS_AGENT.test(l));
  if (!name) return {};
  // Without the registration number often printed after the name.
  const cleaned = name.replace(/\s*[(\[]\s*[\d-]{5,}[\w-]*\s*[)\]].*$/, '').replace(/^[^\p{L}\p{N}]+/u, '').trim().slice(0, 120);
  return cleaned.length >= 3 ? { supplierName: cleaned } : {};
}

// ------------------------------------------------------------------------------------------------ the two forms

const found = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export function parseBill(text: string, options: { suppliers: KnownSupplier[]; today: string }): BillGuess {
  const lines = linesOf(text);
  const totalSen = findTotal(lines);
  return found({
    ...findSupplier(lines, options.suppliers),
    number: findNumber(lines),
    date: findDate(lines, options.today),
    totalSen,
    sstSen: findSst(lines, totalSen),
  });
}

export function parseReceipt(text: string, today: string): ReceiptGuess {
  const lines = linesOf(text);
  const supplier = findSupplier(lines, []).supplierName;
  return found({ payee: supplier?.slice(0, 80), date: findDate(lines, today), amountSen: findTotal(lines) });
}
