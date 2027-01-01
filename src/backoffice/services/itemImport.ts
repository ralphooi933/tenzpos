import { formatRM, parseRM, type Sen } from '../../domain/money';
import type { BoDeps } from '../deps';
import { loadExcelJs } from './exportData';
import { GatewayError } from '../data/gateway';
import { loadCatalog, suggestSku, type CatalogData } from './catalog';

export const IMPORT_COLUMNS = [
  'sku',
  'category',
  'item',
  'variant',
  'price',
  'cost',
  'low_stock_threshold',
  'clearance_price',
  // Optional catalog fields (3b). A blank cell leaves the value as it is (a new item or variant gets the default).
  'description',
  'internal_name',
  'name_alt',
  'min_qty',
  'max_qty',
  'sold_by',
  'open_price',
  'open_price_min',
  'open_price_max',
] as const;

export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;
export const NOT_UTF8 = 'That CSV file is not saved as UTF-8, so names would be broken. Save it as "CSV UTF-8" or as .xlsx and try again.';
export const TOO_BIG_FILE = 'That file is too large (5 MB at most). Split it into smaller files.';
export const TOO_MANY_ROWS = 'That file has too many rows (5,000 at most). Split it into smaller files.';

/** The simple sheet: what a new shop fills in, with the words on its header row. */
export const SIMPLE_COLUMNS = [
  { header: 'Category', width: 20 },
  { header: 'Item', width: 30 },
  { header: 'Size (optional)', width: 18 },
  { header: 'Price (RM)', width: 14 },
  { header: 'Cost (RM, optional)', width: 20 },
] as const;
const SIMPLE_EXAMPLES = [
  ['Drinks', 'Coffee', 'Small', 4, 1.2],
  ['Drinks', 'Coffee', 'Large', 5.5, 1.6],
  ['Drinks', 'Teh tarik', '', 3, 0.9],
  ['Food', 'Nasi lemak', '', 6.5, 3],
] as const;

const LINE_KEY = '__line';
/** The file has no SKU column: its rows are matched by category, item and size. */
const BY_NAME = '__by_name';

export interface ImportPlanRow {
  /** The line in the file (the header is line 1). */
  line: number;
  action: 'create' | 'update' | 'unchanged' | 'error';
  messages: string[];
  sku: string;
  category: string;
  item: string;
  variant: string;
  priceSen: Sen;
  /** Null when the file left it blank: a new variant gets 0, an existing one keeps its value. */
  costSen: Sen | null;
  lowStockThreshold: number | null;
  /** Null when blank. An existing clearance is left alone then; a new variant gets none. */
  clearanceSen: Sen | null;
  clearanceChange: boolean;
  /** The existing variant this row matched by SKU. */
  variantId: string | null;
  /** The optional catalog fields the row set (server keys: description, internal_name, name_alt, min_qty, max_qty, sold_by, open_price, open_price_min_sen, open_price_max_sen). */
  extras: Record<string, string | number | boolean>;
}

export interface ImportPlan {
  rows: ImportPlanRow[];
  ok: boolean;
  /** The parsed file, kept so applying can plan again against the catalog as it is then. */
  source: Array<Record<string, string>>;
  newCategories: string[];
  newItems: Array<{ category: string; name: string }>;
}

// ---------------------------------------------------------------- reading files

export interface Grid {
  rows: string[][];
  /** The file line each row starts on (1-based; a quoted newline counts). */
  lines: number[];
}

/**
 * RFC 4180 CSV into rows of cells. A leading BOM is dropped; quoted fields may hold commas, quotes and
 * newlines. A quote that is never closed is an error naming the line it opened on.
 */
export function parseCsv(input: string): Grid {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  const lines: number[] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 1;
  const endRow = (): void => {
    row.push(cell);
    rows.push(row);
    lines.push(rowLine);
    row = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) line++;
        cell += ch;
      }
    } else if (ch === '"' && cell === '') {
      quoted = true;
      quoteLine = line;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
      line++;
      rowLine = line;
    } else cell += ch;
  }
  if (quoted) throw new Error(`Line ${quoteLine}: a quote opened here is never closed`);
  if (cell !== '' || row.length > 0) endRow();
  return { rows, lines };
}

const HEADER_WORDS: Record<string, string> = { size: 'variant', item_name: 'item', name: 'item', code: 'sku' };
/** "Price (RM)" is price, "Size (optional)" is variant. */
const normalizeHeader = (h: string): string => {
  const word = h.replace(/\([^()]*\)/g, ' ').trim().toLowerCase().replace(/\s+/g, '_');
  return HEADER_WORDS[word] ?? word;
};
/** In the simple sheet "RM 1,250.00" is 1250.00. Any other comma ("12,5") stays, and is an error. */
const plainAmount = (s: string): string => {
  const n = s.replace(/^rm\s*/i, '');
  return /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(n) ? n.replace(/,/g, '') : n;
};

/** Turns a grid into records. `strictWidth` (CSV) refuses a row with a different number of cells than the header. */
function toRecords(grid: string[][], lines?: number[], strictWidth = false): Array<Record<string, string>> {
  const rawHead = grid[0] ?? [];
  const head = rawHead.map(normalizeHeader);
  const known = IMPORT_COLUMNS as readonly string[];
  const seen = new Set<string>();
  for (const [col, h] of head.entries()) {
    if (h === '') {
      if (grid.slice(1).some((r) => (r[col] ?? '').trim() !== '')) {
        throw new Error(`Line 1: column ${col + 1} has data but no name in the header (unnamed column)`);
      }
    } else if (!known.includes(h)) {
      throw new Error(`Line 1: unknown column "${rawHead[col]!.trim()}" (the columns are ${IMPORT_COLUMNS.join(', ')})`);
    } else if (seen.has(h)) {
      throw new Error(`Line 1: column "${h}" appears twice in the header`);
    } else seen.add(h);
  }
  const byName = !head.includes('sku');
  const missing = ['category', 'item', 'price', ...(byName ? [] : ['variant'])].filter((c) => !head.includes(c));
  if (missing.length > 0) throw new Error(`Missing column: ${missing.join(', ')}`);
  const out: Array<Record<string, string>> = [];
  for (const [i, cells] of grid.slice(1).entries()) {
    if (cells.every((c) => c.trim() === '')) continue;
    const line = lines?.[i + 1] ?? i + 2;
    if (strictWidth && cells.length !== head.length) {
      throw new Error(`Line ${line}: has ${cells.length} columns but the header has ${head.length}`);
    }
    const rec: Record<string, string> = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, '']));
    head.forEach((h, col) => {
      if (h !== '') rec[h] = (cells[col] ?? '').trim();
    });
    rec[LINE_KEY] = String(line);
    if (byName) {
      for (const c of ['price', 'cost']) rec[c] = plainAmount(rec[c]!);
      rec[BY_NAME] = '1';
      // An item with one size is sold under its own name.
      if (rec.variant === '') rec.variant = rec.item!;
    }
    out.push(rec);
  }
  return out;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(Number(v.toFixed(6))) : '';
  if (typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as { result?: unknown; richText?: Array<{ text?: string }>; text?: unknown };
    if (o.richText) return o.richText.map((t) => t.text ?? '').join('');
    if ('result' in o) return cellText(o.result);
    if ('text' in o) return cellText(o.text);
  }
  return '';
}

/** The rows of an `.xlsx` (first sheet) or `.csv` file as text, keyed by the import columns, plus `__line`. */
export async function parseImportFile(file: { name: string; bytes: Uint8Array }): Promise<Array<Record<string, string>>> {
  const name = file.name.toLowerCase();
  if (file.bytes.byteLength > IMPORT_MAX_BYTES) throw new Error(TOO_BIG_FILE);
  if (name.endsWith('.csv')) {
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
    } catch {
      throw new Error(NOT_UTF8);
    }
    const g = parseCsv(decoded);
    if (g.rows.length > IMPORT_MAX_ROWS + 1) throw new Error(TOO_MANY_ROWS);
    return toRecords(g.rows, g.lines, true);
  }
  if (name.endsWith('.xlsx')) {
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    const buf = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
    try {
      await wb.xlsx.load(buf);
    } catch {
      throw new Error('That file could not be read as an Excel workbook');
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new Error('The workbook has no sheet');
    if (ws.rowCount > IMPORT_MAX_ROWS + 1) throw new Error(TOO_MANY_ROWS);
    const width = Math.max(ws.columnCount, 1);
    const grid: string[][] = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      grid.push(Array.from({ length: width }, (_, c) => cellText(row.getCell(c + 1).value)));
    }
    return toRecords(grid);
  }
  throw new Error('Choose an .xlsx or .csv file');
}

export async function buildImportTemplate(): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const ws = wb.addWorksheet('Items');
  ws.columns = IMPORT_COLUMNS.map((c) => ({ header: c, key: c, width: Math.max(14, c.length + 2) }));
  ws.getRow(1).font = { bold: true };
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

/** The simple sheet, empty, with a second sheet that shows how it is filled in (only the first sheet is read). */
export async function buildSimpleTemplate(): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  for (const name of ['My menu', 'Example']) {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = SIMPLE_COLUMNS.map((c) => ({ header: c.header, width: c.width }));
    ws.getRow(1).font = { bold: true };
    for (const col of [4, 5]) ws.getColumn(col).numFmt = '0.00';
    if (name === 'Example') for (const row of SIMPLE_EXAMPLES) ws.addRow([...row]);
  }
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

// ---------------------------------------------------------------- planning

const key = (s: string): string => s.trim().toLowerCase();
const YES = new Set(['yes', 'y', 'true', '1', 'on']);
const NO = new Set(['no', 'n', 'false', '0', 'off']);
const isWhole = (s: string): boolean => /^\d+$/.test(s) && Number.isSafeInteger(Number(s));

/** The optional catalog columns of one row, as server keys; problems are pushed onto `errors`. */
function readExtras(get: (c: string) => string, errors: string[]): ImportPlanRow['extras'] {
  const out: ImportPlanRow['extras'] = {};
  if (get('description') !== '') {
    if (get('description').length > 1000) errors.push('Description is longer than 1000 characters');
    else out.description = get('description');
  }
  for (const [col, label] of [['internal_name', 'Internal name'], ['name_alt', 'Second-language name']] as const) {
    if (get(col) === '') continue;
    if (get(col).length > 80) errors.push(`${label} is longer than 80 characters`);
    else out[col] = get(col);
  }
  for (const col of ['min_qty', 'max_qty'] as const) {
    if (get(col) === '') continue;
    if (isWhole(get(col)) && Number(get(col)) >= 1) out[col] = Number(get(col));
    else errors.push(`${col === 'min_qty' ? 'Minimum' : 'Maximum'} quantity must be a whole number, 1 or more`);
  }
  if (typeof out.min_qty === 'number' && typeof out.max_qty === 'number' && out.min_qty > out.max_qty) {
    errors.push('Minimum quantity cannot exceed the maximum');
  }
  if (get('sold_by') !== '') {
    const v = key(get('sold_by')).replace(/\s+/g, '');
    if (v === 'unit' || v === 'each') out.sold_by = 'unit';
    else if (v === 'kg') out.sold_by = 'kg';
    else if (v === '100g') out.sold_by = '100g';
    else errors.push('sold_by must be unit, kg or 100g');
  }
  if (get('open_price') !== '') {
    const v = key(get('open_price'));
    if (YES.has(v)) out.open_price = true;
    else if (NO.has(v)) out.open_price = false;
    else errors.push('open_price must be yes or no');
  }
  for (const [col, k] of [['open_price_min', 'open_price_min_sen'], ['open_price_max', 'open_price_max_sen']] as const) {
    if (get(col) === '') continue;
    const sen = parseRM(get(col));
    if (sen === null) errors.push(`${col} is not a valid amount (write it like 5.00)`);
    else out[k] = sen;
  }
  if (typeof out.open_price_min_sen === 'number' && typeof out.open_price_max_sen === 'number' && out.open_price_min_sen > out.open_price_max_sen) {
    errors.push('open_price_min cannot exceed open_price_max');
  }
  if (out.open_price === true && (out.sold_by === 'kg' || out.sold_by === '100g')) {
    errors.push('A variant is either open price or sold by weight, not both');
  }
  return out;
}

interface Lookups {
  catByName: Map<string, CatalogData['categories'][number]>;
  itemByName: Map<string, CatalogData['items'][number]>;
  variantBySku: Map<string, CatalogData['variants'][number]>;
  /** Base variant id to its clearance version. */
  clearanceOf: Map<string, CatalogData['variants'][number]>;
  catName: Map<string, string>;
  itemName: Map<string, string>;
}

function catalogLookups(existing: CatalogData): Lookups {
  // Names can repeat: an active category or item wins over an archived one.
  const catByName = new Map<string, CatalogData['categories'][number]>();
  for (const c of existing.categories) {
    const k = key(c.name);
    const had = catByName.get(k);
    if (!had || (!had.active && c.active)) catByName.set(k, c);
  }
  const itemByName = new Map<string, CatalogData['items'][number]>();
  for (const i of existing.items) {
    const k = `${i.categoryId}|${key(i.name)}`;
    const had = itemByName.get(k);
    if (!had || (!had.active && i.active)) itemByName.set(k, i);
  }
  return {
    catByName,
    itemByName,
    variantBySku: new Map(existing.variants.map((v) => [key(v.sku), v])),
    clearanceOf: new Map(existing.variants.filter((v) => v.clearanceOfVariantId).map((v) => [v.clearanceOfVariantId!, v])),
    catName: new Map(existing.categories.map((c) => [c.id, c.name])),
    itemName: new Map(existing.items.map((i) => [i.id, i.name])),
  };
}

type RowValues = Pick<ImportPlanRow, 'sku' | 'category' | 'item' | 'variant' | 'priceSen' | 'costSen' | 'lowStockThreshold' | 'clearanceSen' | 'extras'> & {
  /** The price cell holds a valid amount. */
  priceOk: boolean;
};

/** One row's cells as values; problems are pushed onto `errors`. */
function readRow(get: (c: string) => string, errors: string[]): RowValues {
  const sku = get('sku');
  const category = get('category');
  const item = get('item');
  const variant = get('variant');
  if (category === '') errors.push('Category is required');
  if (item === '') errors.push('Item is required');
  if (variant === '') errors.push('Variant is required');

  let priceSen = 0;
  let priceOk = false;
  if (get('price') === '') errors.push('Price is required');
  else {
    const p = parseRM(get('price'));
    if (p === null) errors.push('Price is not a valid amount (write it like 4.50)');
    else {
      priceSen = p;
      priceOk = true;
    }
  }
  let costSen: Sen | null = null;
  if (get('cost') !== '') {
    costSen = parseRM(get('cost'));
    if (costSen === null) errors.push('Cost is not a valid amount (write it like 2.00)');
  }
  let lowStockThreshold: number | null = null;
  if (get('low_stock_threshold') !== '') {
    if (isWhole(get('low_stock_threshold'))) lowStockThreshold = Number(get('low_stock_threshold'));
    else errors.push('Low-stock threshold must be a whole number, 0 or more');
  }
  let clearanceSen: Sen | null = null;
  if (get('clearance_price') !== '') {
    clearanceSen = parseRM(get('clearance_price'));
    if (clearanceSen === null) errors.push('Clearance price is not a valid amount (write it like 2.50)');
  }
  const extras = readExtras(get, errors);
  if (clearanceSen !== null && priceOk && clearanceSen > priceSen) errors.push('Clearance price cannot exceed the price');
  return { sku, category, item, variant, priceSen, costSen, lowStockThreshold, clearanceSen, extras, priceOk };
}

/** A row whose SKU matched `match`: whether it changes anything, and what stands in the way. */
function planUpdate(
  r: RowValues,
  match: CatalogData['variants'][number],
  existing: CatalogData,
  l: Lookups,
  errors: string[],
  notes: string[],
): { action: ImportPlanRow['action']; clearanceChange: boolean } {
  if (match.isClearance) {
    errors.push('Clearance versions are managed from their base variant');
    return { action: 'error', clearanceChange: false };
  }
  const { category, item, variant, priceSen, costSen, lowStockThreshold, clearanceSen, extras, priceOk } = r;
  const current = l.clearanceOf.get(match.id);
  if (key(category) !== key(l.catName.get(match.categoryId) ?? '') || key(item) !== key(l.itemName.get(match.itemId) ?? '')) {
    notes.push('The item and category are not moved by an import');
  }
  const dearest = clearanceSen ?? current?.priceSen ?? null;
  if (priceOk && dearest !== null && dearest > priceSen && clearanceSen === null) {
    errors.push(`Price cannot go below the clearance price (${formatRM(dearest)})`);
  }
  if (
    key(variant) !== key(match.name) &&
    existing.variants.some((v) => v.id !== match.id && v.itemId === match.itemId && v.active && !v.isClearance && key(v.name) === key(variant))
  ) {
    errors.push('Another variant of this item already has that name');
  }
  if (clearanceSen !== null && !match.active) errors.push('The base variant is archived, so it cannot have a clearance version');
  const clearanceChange = clearanceSen !== null && (!current || !current.active || current.priceSen !== clearanceSen);
  const owner = existing.items.find((i) => i.id === match.itemId);
  const extraChanged =
    (extras.description !== undefined && extras.description !== (owner?.description ?? null)) ||
    (extras.internal_name !== undefined && extras.internal_name !== (owner?.internalName ?? null)) ||
    (extras.name_alt !== undefined && extras.name_alt !== (owner?.nameAlt ?? null)) ||
    (extras.min_qty !== undefined && extras.min_qty !== (owner?.minQty ?? null)) ||
    (extras.max_qty !== undefined && extras.max_qty !== (owner?.maxQty ?? null)) ||
    (extras.sold_by !== undefined && extras.sold_by !== (match.soldBy ?? 'unit')) ||
    (extras.open_price !== undefined && extras.open_price !== (match.openPrice === true)) ||
    (extras.open_price_min_sen !== undefined && extras.open_price_min_sen !== (match.openPriceMinSen ?? null)) ||
    (extras.open_price_max_sen !== undefined && extras.open_price_max_sen !== (match.openPriceMaxSen ?? null));
  if ((clearanceSen !== null || current?.active) && (extras.open_price === true || (extras.sold_by !== undefined && extras.sold_by !== 'unit'))) {
    errors.push('Open-price and weighed variants have no clearance price');
  }
  const changed = extraChanged ||
    variant !== match.name ||
    priceSen !== match.priceSen ||
    (costSen !== null && costSen !== match.costSen) ||
    (lowStockThreshold !== null && lowStockThreshold !== match.lowStockThreshold);
  return { action: changed || clearanceChange ? 'update' : 'unchanged', clearanceChange };
}

/** A row with no matching SKU: a new variant. `taken` and `seenNewVariant` carry over from the rows before. */
function planCreate(
  r: RowValues,
  existing: CatalogData,
  l: Lookups,
  taken: Set<string>,
  seenNewVariant: Set<string>,
  errors: string[],
  notes: string[],
): { sku: string; clearanceChange: boolean } {
  const { sku, category, item, variant, costSen, clearanceSen } = r;
  const cat = l.catByName.get(key(category));
  const it = cat ? l.itemByName.get(`${cat.id}|${key(item)}`) : undefined;
  if (cat && !cat.active) errors.push(`Category "${cat.name}" is archived`);
  else if (it && !it.active) errors.push(`Item "${it.name}" is archived`);
  if (it && existing.variants.some((v) => v.itemId === it.id && !v.isClearance && key(v.name) === key(variant))) {
    errors.push('That variant already exists: put its SKU in the file to update it');
  }
  const fileKey = `${key(category)}|${key(item)}|${key(variant)}`;
  if (seenNewVariant.has(fileKey)) errors.push('The same variant appears twice in the file');
  seenNewVariant.add(fileKey);
  if (errors.length > 0) return { sku, clearanceChange: false };
  let outSku = sku;
  if (sku === '') {
    outSku = suggestSku(item, variant, taken);
    taken.add(outSku);
    notes.push(`SKU ${outSku} suggested`);
  }
  if (costSen === null) notes.push('Cost is blank, so it is set to RM 0.00');
  return { sku: outSku, clearanceChange: clearanceSen !== null };
}

/** A SKU written twice in the file is an error on every row that writes it. `out` is in the order of `rows`. */
function markDuplicateSkus(rows: Array<Record<string, string>>, out: ImportPlanRow[]): void {
  const written = new Map<string, number>();
  for (const r of rows) {
    const s = (r.sku ?? '').trim().toUpperCase();
    if (s !== '') written.set(s, (written.get(s) ?? 0) + 1);
  }
  for (const [i, r] of out.entries()) {
    const s = (rows[i]!.sku ?? '').trim().toUpperCase();
    if (s !== '' && (written.get(s) ?? 0) > 1) {
      r.action = 'error';
      r.messages.unshift('Duplicate SKU in the file');
    }
  }
}

/** The categories and items the new rows would make. */
function newNames(out: ImportPlanRow[], l: Lookups): Pick<ImportPlan, 'newCategories' | 'newItems'> {
  const newCategories: string[] = [];
  const newItems: Array<{ category: string; name: string }> = [];
  for (const r of out) {
    if (r.action !== 'create') continue;
    const cat = l.catByName.get(key(r.category));
    if (!cat && !newCategories.some((n) => key(n) === key(r.category))) newCategories.push(r.category);
    const it = cat ? l.itemByName.get(`${cat.id}|${key(r.item)}`) : undefined;
    if (!it && !newItems.some((n) => key(n.category) === key(r.category) && key(n.name) === key(r.item))) {
      newItems.push({ category: r.category, name: r.item });
    }
  }
  return { newCategories, newItems };
}

/** What importing `rows` would do to `existing`. Pure: nothing is written. `ok` is false while any row is an error. */
export function planItemImport(rows: Array<Record<string, string>>, existing: CatalogData): ImportPlan {
  const l = catalogLookups(existing);

  // Every SKU the suggestions must avoid: the catalog's and every one the file names itself.
  const taken = new Set(existing.variants.map((v) => v.sku.toUpperCase()));
  for (const r of rows) if ((r.sku ?? '').trim() !== '') taken.add(r.sku!.trim().toUpperCase());

  const nameOf = (category: string, item: string, variant: string) => `${key(category)}|${key(item)}|${key(variant)}`;
  /** What a row without a code is matched by. An archived item is not: planCreate says that it is. */
  const byName = new Map(
    existing.variants
      .filter((v) => v.active && !v.isClearance && existing.items.some((i) => i.id === v.itemId && i.active))
      .map((v) => [nameOf(l.catName.get(v.categoryId) ?? '', l.itemName.get(v.itemId) ?? '', v.name), v]),
  );
  const seenName = new Set<string>();

  const seenNewVariant = new Set<string>();
  const out: ImportPlanRow[] = [];

  for (const [index, raw] of rows.entries()) {
    const errors: string[] = [];
    const notes: string[] = [];
    const values = readRow((c) => (raw[c] ?? '').trim(), errors);
    const { sku, category, item, variant, priceSen, costSen, lowStockThreshold, clearanceSen, extras } = values;

    const named = raw[BY_NAME] === '1';
    const match = named ? byName.get(nameOf(category, item, variant)) : sku === '' ? undefined : l.variantBySku.get(key(sku));
    if (named && match) {
      if (seenName.has(match.id)) errors.push('The same item appears twice in the file');
      seenName.add(match.id);
    }
    let action: ImportPlanRow['action'] = 'create';
    let outSku = sku;
    let clearanceChange = false;
    if (match) {
      outSku = match.sku;
      ({ action, clearanceChange } = planUpdate(values, match, existing, l, errors, notes));
    } else if (category !== '' && item !== '' && variant !== '') {
      ({ sku: outSku, clearanceChange } = planCreate(values, existing, l, taken, seenNewVariant, errors, notes));
    }

    out.push({
      line: Number(raw[LINE_KEY]) || index + 2,
      action: errors.length > 0 ? 'error' : action,
      // Codes and blank costs are nothing to tell someone who filled in the simple sheet.
      messages: named ? errors : [...errors, ...notes],
      sku: outSku,
      category,
      item,
      variant,
      priceSen,
      costSen,
      lowStockThreshold,
      clearanceSen,
      clearanceChange,
      variantId: match && !match.isClearance ? match.id : null,
      extras,
    });
  }

  markDuplicateSkus(rows, out);
  return { rows: out, ok: out.every((r) => r.action !== 'error'), source: rows, ...newNames(out, l) };
}

// ---------------------------------------------------------------- applying

const signature = (p: ImportPlan): string =>
  JSON.stringify([p.rows.map((r) => [r.line, r.action, r.sku, r.clearanceChange, r.extras]), p.newCategories, p.newItems]);

/**
 * Applies a plan with one server call (`bo_import_items`), which writes every row in a single transaction
 * and re-checks it all: either the whole file goes in or nothing does. The file is planned again against
 * the catalog as it is now; if that differs from the preview, nothing is sent.
 */
export async function applyItemImport(deps: BoDeps, plan: ImportPlan): Promise<{ created: number; updated: number }> {
  if (!plan.ok) throw new Error('The file has errors; nothing was imported');
  const catalog = await loadCatalog(deps);
  const fresh = planItemImport(plan.source, catalog);
  if (!fresh.ok || signature(fresh) !== signature(plan)) {
    throw new Error('The catalog changed since the preview. Preview the file again.');
  }
  const rows = fresh.rows
    .filter((r) => r.action === 'create' || r.action === 'update')
    .map((r) => ({
      line: r.line,
      action: r.action,
      category: r.category,
      item: r.item,
      variant: r.variant,
      sku: r.sku,
      price_sen: r.priceSen,
      cost_sen: r.costSen,
      low_stock_threshold: r.lowStockThreshold,
      clearance_sen: r.clearanceChange ? r.clearanceSen : null,
      variant_id: r.variantId,
      ...r.extras,
    }));
  if (rows.length === 0) return { created: 0, updated: 0 };
  try {
    const r = await deps.gw.rpc<{ created: number; updated: number }>('bo_import_items', { p_rows: rows });
    return { created: r.created, updated: r.updated };
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new Error(`Nothing was imported. ${e.reason}`);
    throw e;
  }
}
