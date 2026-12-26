/*
 * MyInvois e-invoice export: the buyer and supplier shapes, the input checks, and THE FIELD MAPPING to the UBL 2.1 JSON
 * documents. Everything about LHDN's format lives in this file.
 *
 * SPECIFICATION FOLLOWED (from memory, NOT verified against the current SDK; the owner must check it before relying on the
 * files): LHDN MyInvois SDK "e-Invoice" document types, JSON representation of UBL 2.1, document version 1.0 (no digital
 * signature), as published at sdk.myinvois.hasil.gov.my and in the e-Invoice Guideline / Specific Guideline of 2024-2025.
 * The assumptions are listed one by one in docs/e-invoice.md.
 *
 * Money is integer sen everywhere and only becomes ringgit (2 decimals) when written into a document.
 */

export const ID_TYPES = ['NRIC', 'BRN', 'PASSPORT', 'ARMY'] as const;
export type IdType = (typeof ID_TYPES)[number];
export const ID_TYPE_LABELS: Record<IdType, string> = {
  NRIC: 'MyKad (NRIC)',
  BRN: 'Business registration',
  PASSPORT: 'Passport',
  ARMY: 'Army number',
};

/** LHDN state codes (17 = not applicable, for a foreign address). */
export const STATE_CODES: ReadonlyArray<readonly [string, string]> = [
  ['01', 'Johor'], ['02', 'Kedah'], ['03', 'Kelantan'], ['04', 'Melaka'], ['05', 'Negeri Sembilan'], ['06', 'Pahang'],
  ['07', 'Pulau Pinang'], ['08', 'Perak'], ['09', 'Perlis'], ['10', 'Selangor'], ['11', 'Terengganu'], ['12', 'Sabah'],
  ['13', 'Sarawak'], ['14', 'WP Kuala Lumpur'], ['15', 'WP Labuan'], ['16', 'WP Putrajaya'], ['17', 'Not applicable'],
];

/** The buyer of a sale. Personal data: it goes to the server with its sale and to no other tablet. */
export interface BuyerDetails {
  name: string;
  tin: string;
  idType: IdType | '';
  idNo: string;
  email: string;
  phone: string;
  address1: string;
  address2: string;
  city: string;
  postcode: string;
  stateCode: string;
  countryCode: string;
}

export const emptyBuyer = (): BuyerDetails => ({
  name: '', tin: '', idType: '', idNo: '', email: '', phone: '', address1: '', address2: '', city: '', postcode: '',
  stateCode: '', countryCode: 'MYS',
});

/**
 * Without the characters that XML (so the spreadsheet) cannot hold, or that the server cannot read at all: control characters
 * other than tab and line ends, half a surrogate pair, U+FFFE and U+FFFF.
 */
// eslint-disable-next-line no-control-regex
const NOT_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu;
export const plainText = (s: string): string => s.replace(NOT_TEXT, '');

/** Trimmed, with the TIN and country in capitals. */
export function cleanBuyer(b: BuyerDetails): BuyerDetails {
  const t = (v: string): string => plainText(v).trim();
  return {
    name: t(b.name), tin: t(b.tin).toUpperCase().replace(/\s+/g, ''), idType: b.idType,
    idNo: b.idType === 'NRIC' ? t(b.idNo).replace(/[\s-]/g, '') : t(b.idNo),
    email: t(b.email), phone: t(b.phone), address1: t(b.address1), address2: t(b.address2), city: t(b.city),
    postcode: t(b.postcode), stateCode: b.stateCode, countryCode: (t(b.countryCode) || 'MYS').toUpperCase(),
  };
}

// The TIN shape is deliberately loose (letters then digits); the exact lengths per TIN type are not confirmed.
const TIN = /^[A-Z]{1,3}[0-9]{8,13}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** What is wrong with what has been typed (not whether it is complete), or null. The server checks the same things. */
export function buyerFormatProblem(buyer: BuyerDetails): string | null {
  const b = cleanBuyer(buyer);
  if (b.tin !== '' && !TIN.test(b.tin)) return 'The TIN should be letters followed by digits';
  if (b.idType === 'NRIC' && b.idNo !== '' && !/^\d{12}$/.test(b.idNo)) return 'A MyKad number is 12 digits';
  if (b.idType !== 'NRIC' && b.idNo !== '' && !/^[A-Za-z0-9 /-]{1,20}$/.test(b.idNo)) return 'The ID number has characters that are not allowed';
  if (b.idType === '' && b.idNo !== '') return 'Choose the ID type';
  if (b.email !== '' && !EMAIL.test(b.email)) return 'The email does not look right';
  if (b.countryCode === 'MYS' && b.postcode !== '' && !/^\d{5}$/.test(b.postcode)) return 'A postcode is 5 digits';
  return null;
}

// ---------------------------------------------------------------- documents (as app.ei_docs returns them)

export interface SupplierDetails {
  supplier_name: string;
  tin: string;
  reg_type: IdType;
  reg_no: string;
  sst_no: string;
  ttx_no: string;
  msic_code: string;
  business_activity: string;
  /** LHDN tax type of the shop's SST: 01 Sales Tax, 02 Service Tax. */
  tax_type: '01' | '02';
  address1: string;
  address2: string;
  city: string;
  postcode: string;
  state_code: string;
  email: string;
  phone: string;
}

/** A buyer as the server returns it (snake_case). */
export interface BuyerRow {
  name: string;
  tin: string;
  id_type: string;
  id_no: string;
  email: string;
  phone: string;
  address1: string;
  address2: string;
  city: string;
  postcode: string;
  state_code: string;
  country_code: string;
}

export interface DocLine {
  description: string;
  qty: number;
  /** Null for a refund line: it is worked out from the net. */
  unitPriceSen: number | null;
  grossSen: number;
  netSen: number;
  sstSen: number;
  sstRateBp: number;
  classification: string;
}

export interface DocCharge {
  rateBp: number;
  amountSen: number;
  sstSen: number;
}

export type DocKind = 'invoice' | 'consolidated' | 'credit_note';

export interface EinvoiceDoc {
  key: string;
  kind: DocKind;
  no: string;
  outletId: string;
  periodStart: string;
  periodEnd: string;
  saleId: string | null;
  refundId: string | null;
  isVoid: boolean;
  buyer: BuyerRow | null;
  original: { no: string; kind: DocKind; exported: boolean; receiptNo: string; date: string } | null;
  lines: DocLine[];
  charges: DocCharge[];
  netSen: number;
  chargeSen: number;
  sstSen: number;
  roundingSen: number;
  payableSen: number;
  receipts: Array<{ saleId: string; refundId: string | null; receiptNo: string; date: string; payableSen: number }>;
  status: 'new' | 'unchanged' | 'changed';
  previousPayableSen: number | null;
  newReceipts: number;
  exportedReceipts: number;
  lastExportedAt: string | null;
  lastExportedBy: string | null;
}

/** LHDN's general buyer TINs. */
export const GENERAL_PUBLIC_TIN = 'EI00000000010';
export const FOREIGN_BUYER_TIN = 'EI00000000020';
/** MyInvois refuses a document larger than this (not confirmed). */
export const MAX_DOC_BYTES = 300 * 1024;

const TYPE_CODE: Record<DocKind, string> = { invoice: '01', consolidated: '01', credit_note: '02' };

type Node = Record<string, unknown>;
const v = (value: unknown, extra: Node = {}): Node[] => [{ _: value, ...extra }];
const rm = (sen: number): number => Math.round(sen) / 100;
const amount = (sen: number): Node[] => v(rm(sen), { currencyID: 'MYR' });
const id = (value: string, scheme: string): Node => ({ ID: v(value, { schemeID: scheme }) });

interface Party {
  name: string;
  tin: string;
  idType: string;
  idNo: string;
  sst: string;
  ttx: string | null;
  address1: string;
  address2: string;
  city: string;
  postcode: string;
  state: string;
  country: string;
  phone: string;
  email: string;
}

function party(p: Party, industry?: { code: string; name: string }): Node {
  return {
    Party: [{
      ...(industry ? { IndustryClassificationCode: v(industry.code, { name: industry.name }) } : {}),
      PartyIdentification: [
        id(p.tin, 'TIN'),
        id(p.idNo || 'NA', p.idType || 'BRN'),
        id(p.sst || 'NA', 'SST'),
        ...(p.ttx === null ? [] : [id(p.ttx || 'NA', 'TTX')]),
      ],
      PostalAddress: [{
        CityName: v(p.city),
        PostalZone: v(p.postcode),
        CountrySubentityCode: v(p.state || '17'),
        AddressLine: [p.address1, p.address2].filter((line, i) => i === 0 || line !== '').map((line) => ({ Line: v(line || 'NA') })),
        Country: [{ IdentificationCode: v(p.country || 'MYS', { listID: 'ISO3166-1', listAgencyID: '6' }) }],
      }],
      PartyLegalEntity: [{ RegistrationName: v(p.name) }],
      Contact: [{ Telephone: v(p.phone || 'NA'), ElectronicMail: v(p.email || 'NA') }],
    }],
  };
}

const supplierParty = (s: SupplierDetails): Node =>
  party(
    {
      name: s.supplier_name, tin: s.tin, idType: s.reg_type, idNo: s.reg_no, sst: s.sst_no, ttx: s.ttx_no,
      address1: s.address1, address2: s.address2, city: s.city, postcode: s.postcode, state: s.state_code, country: 'MYS',
      phone: s.phone, email: s.email,
    },
    { code: s.msic_code, name: s.business_activity },
  );

function buyerParty(b: BuyerRow | null): Node {
  if (!b) {
    // General public: the consolidated invoice, and credit notes against it.
    return party({
      name: 'General Public', tin: GENERAL_PUBLIC_TIN, idType: 'BRN', idNo: 'NA', sst: 'NA', ttx: null,
      address1: 'NA', address2: '', city: '', postcode: '', state: '17', country: 'MYS', phone: 'NA', email: '',
    });
  }
  // A private person who gave a MyKad (or army or passport) number but no TIN uses LHDN's general TIN for it.
  const tin = b.tin || (b.id_type === 'PASSPORT' ? FOREIGN_BUYER_TIN : GENERAL_PUBLIC_TIN);
  return party({
    name: b.name, tin, idType: b.id_type, idNo: b.id_no, sst: 'NA', ttx: null, address1: b.address1, address2: b.address2,
    city: b.city, postcode: b.postcode, state: b.state_code, country: b.country_code, phone: b.phone, email: b.email,
  });
}

/** 06 = not applicable (no SST on it). */
const category = (rateBp: number, taxType: string): Node[] => [{
  ID: v(rateBp > 0 ? taxType : '06'),
  ...(rateBp > 0 ? { Percent: v(rateBp / 100) } : {}),
  TaxScheme: [{ ID: v('OTH', { schemeID: 'UN/ECE 5153', schemeAgencyID: '6' }) }],
}];

const subtotal = (taxable: number, tax: number, rateBp: number, taxType: string): Node => ({
  TaxableAmount: amount(taxable),
  TaxAmount: amount(tax),
  TaxCategory: category(rateBp, taxType),
});

/** One TaxSubtotal per rate, over the lines and the service charge. */
export function taxSubtotals(doc: Pick<EinvoiceDoc, 'lines' | 'charges'>): Array<{ rateBp: number; taxableSen: number; taxSen: number }> {
  const by = new Map<number, { rateBp: number; taxableSen: number; taxSen: number }>();
  const add = (rateBp: number, taxableSen: number, taxSen: number): void => {
    const e = by.get(rateBp) ?? { rateBp, taxableSen: 0, taxSen: 0 };
    e.taxableSen += taxableSen;
    e.taxSen += taxSen;
    by.set(rateBp, e);
  };
  for (const l of doc.lines) add(l.sstRateBp, l.netSen, l.sstSen);
  for (const c of doc.charges) add(c.rateBp, c.amountSen, c.sstSen);
  return [...by.values()].sort((a, b) => a.rateBp - b.rateBp);
}

function invoiceLine(l: DocLine, i: number, taxType: string): Node {
  const discount = l.grossSen - l.netSen;
  return {
    ID: v(String(i + 1)),
    InvoicedQuantity: v(l.qty, { unitCode: 'C62' }),
    LineExtensionAmount: amount(l.netSen),
    ...(discount > 0
      ? { AllowanceCharge: [{ ChargeIndicator: v(false), AllowanceChargeReason: v('Discount'), Amount: amount(discount) }] }
      : {}),
    TaxTotal: [{ TaxAmount: amount(l.sstSen), TaxSubtotal: [subtotal(l.netSen, l.sstSen, l.sstRateBp, taxType)] }],
    Item: [{
      CommodityClassification: [{ ItemClassificationCode: v(l.classification, { listID: 'CLASS' }) }],
      Description: v(l.description),
    }],
    Price: [{ PriceAmount: v(l.unitPriceSen !== null ? rm(l.unitPriceSen) : Number((l.grossSen / l.qty / 100).toFixed(6)), { currencyID: 'MYR' }) }],
    ItemPriceExtension: [{ Amount: amount(l.grossSen) }],
  };
}

/**
 * One document in the MyInvois UBL 2.1 JSON structure. `issuedAt` is when the file is made (LHDN only accepts a recent issue
 * date); the sale's own date is the invoice period. Throws if the parts do not add up to what was paid.
 */
export function toUblDocument(doc: EinvoiceDoc, supplier: SupplierDetails, issuedAt: Date): Node {
  const taxable = doc.netSen + doc.chargeSen;
  const inclusive = taxable + doc.sstSen;
  if (inclusive + doc.roundingSen !== doc.payableSen) throw new Error(`${doc.no}: the amounts do not add up`);
  const iso = issuedAt.toISOString();
  const taxType = supplier.tax_type;
  const invoice: Node = {
    ID: v(doc.no),
    IssueDate: v(iso.slice(0, 10)),
    IssueTime: v(`${iso.slice(11, 19)}Z`),
    InvoiceTypeCode: v(TYPE_CODE[doc.kind], { listVersionID: '1.0' }),
    DocumentCurrencyCode: v('MYR'),
    TaxCurrencyCode: v('MYR'),
    InvoicePeriod: [{
      StartDate: v(doc.periodStart),
      EndDate: v(doc.periodEnd),
      Description: v(doc.kind === 'consolidated' ? 'Monthly' : 'Transaction date'),
    }],
    ...(doc.original
      ? { BillingReference: [{ InvoiceDocumentReference: [{ UUID: v('NA'), ID: v(doc.original.no) }] }] }
      : {}),
    AccountingSupplierParty: [supplierParty(supplier)],
    AccountingCustomerParty: [buyerParty(doc.buyer)],
    ...(doc.chargeSen !== 0
      ? { AllowanceCharge: [{ ChargeIndicator: v(true), AllowanceChargeReason: v('Service charge'), Amount: amount(doc.chargeSen) }] }
      : {}),
    TaxTotal: [{
      TaxAmount: amount(doc.sstSen),
      TaxSubtotal: taxSubtotals(doc).map((t) => subtotal(t.taxableSen, t.taxSen, t.rateBp, taxType)),
    }],
    LegalMonetaryTotal: [{
      LineExtensionAmount: amount(doc.netSen),
      TaxExclusiveAmount: amount(taxable),
      TaxInclusiveAmount: amount(inclusive),
      AllowanceTotalAmount: amount(0),
      ChargeTotalAmount: amount(doc.chargeSen),
      PayableRoundingAmount: amount(doc.roundingSen),
      PayableAmount: amount(doc.payableSen),
    }],
    InvoiceLine: doc.lines.map((l, i) => invoiceLine(l, i, taxType)),
  };
  return {
    _D: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
    _A: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
    _B: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
    Invoice: [invoice],
  };
}
