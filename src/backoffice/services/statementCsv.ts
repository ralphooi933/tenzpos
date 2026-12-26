import { parseCsv } from './itemImport';

/*
 * Reading a bank statement saved as CSV. The file is treated as hostile: it is limited in size, rows and columns, and a date
 * or an amount is taken only in the exact shapes below. Nothing is guessed silently: what cannot be read is shown in the
 * preview, and a line with an amount that cannot be read stops the upload. The server checks every line again.
 */

export const MAX_BYTES = 1_000_000;
export const MAX_ROWS = 5000;
export const MAX_COLUMNS = 40;
export const MAX_CELL = 1000;

export type DateFormat = 'dmy' | 'ymd' | 'dMy';

export const DATE_FORMATS: Array<{ id: DateFormat; label: string }> = [
  { id: 'dmy', label: 'Day first: 31/12/2026' },
  { id: 'ymd', label: 'Year first: 2026-12-31' },
  { id: 'dMy', label: 'With month name: 31 Dec 2026' },
];

export interface Mapping {
  /** The row that names the columns (0-based). */
  headerRow: number;
  date: number | null;
  description: number | null;
  description2: number | null;
  /** 'signed': one amount column. 'split': one column for money out, one for money in. */
  mode: 'signed' | 'split';
  amount: number | null;
  out: number | null;
  in: number | null;
  balance: number | null;
  /** 'signed' only: the column that says whether each amount is money out (DR, D) or money in (CR, K). */
  drcr?: number | null;
  /** 'signed' with nothing saying which way: the person said every amount without a sign is money in, or money out. */
  allWay?: 'in' | 'out' | null;
  dateFormat: DateFormat;
}

export interface StatementLine {
  date: string;
  description: string;
  amount_sen: number;
  balance_sen?: number;
}

export interface Preview {
  lines: Array<StatementLine & { line: number }>;
  problems: Array<{ line: number; why: string }>;
  /** Rows with neither a date nor money (headings, totals, "balance brought forward"). */
  skipped: number;
  /** Nothing says which amounts are money out: ask the person (Mapping.allWay). */
  askWay?: boolean;
  /** Some amounts carry their own + or -: the question is only about the others. */
  askRest?: boolean;
}

export function readGrid(bytes: Uint8Array): string[][] {
  if (bytes.byteLength > MAX_BYTES) throw new Error('That file is too big. Download one month at a time (at most 1 MB).');
  if (bytes.includes(0)) throw new Error('That is not a CSV file. In your online banking choose CSV, or save the spreadsheet as CSV.');
  const text = new TextDecoder('utf-8').decode(bytes);
  const rows = parseCsv(text).rows;
  if (rows.length > MAX_ROWS + 30) throw new Error(`That file has too many lines. At most ${MAX_ROWS} at a time.`);
  for (const r of rows) {
    if (r.length > MAX_COLUMNS) throw new Error('That file has too many columns to be a bank statement.');
    if (r.some((c) => c.length > MAX_CELL)) throw new Error('A cell in that file is far too long.');
  }
  if (rows.length === 0) throw new Error('That file is empty.');
  return rows;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoDate(y: number, m: number, d: number): string | null {
  const year = y < 100 ? 2000 + y : y;
  if (year < 2000 || year > 2100 || m < 1 || m > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(year, m, 0)).getUTCDate()) return null;
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseDate(text: string, format: DateFormat): string | null {
  // Some banks add a time after the date.
  const t = text.trim().replace(/[ T]\d{1,2}:\d{2}(:\d{2})?(\s*[AaPp][Mm])?$/, '');
  if (format === 'dmy') {
    const m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})$/.exec(t);
    return m ? isoDate(Number(m[4]), Number(m[3]), Number(m[1])) : null;
  }
  if (format === 'ymd') {
    const m = /^(\d{4})([/-]?)(\d{2})\2(\d{2})$/.exec(t);
    return m ? isoDate(Number(m[1]), Number(m[3]), Number(m[4])) : null;
  }
  const m = /^(\d{1,2})[ -]([A-Za-z]{3})[A-Za-z]{0,6}[ -](\d{4}|\d{2})$/.exec(t);
  return m ? isoDate(Number(m[3]), MONTHS.indexOf(m[2]!.toLowerCase()) + 1, Number(m[1])) : null;
}

/** Sen, signed. 0 for an empty cell (or a lone dash); null when it is not an amount. */
export function parseAmount(text: string): number | null {
  let t = text.trim();
  if (t === '' || t === '-') return 0;
  let sign = 1;
  const tail = /\s*(\+|-|CR|DR)$/i.exec(t);
  if (tail) {
    if (tail[1] === '-' || tail[1]!.toUpperCase() === 'DR') sign = -1;
    t = t.slice(0, tail.index);
  }
  const head = /^([+-])?\s*(?:RM|MYR)?\s*([+-])?\s*/i.exec(t)!;
  const lead = head[1] ?? head[2];
  if (lead && (tail || (head[1] && head[2]))) return null;
  if (lead === '-') sign = -1;
  t = t.slice(head[0].length);
  const m = /^(\d{1,3}(?:,\d{3}){0,4}|\d{1,12})(?:\.(\d{1,2}))?$/.exec(t) ?? /^()\.(\d{1,2})$/.exec(t);
  if (!m) return null;
  const sen = Number(m[1]!.replace(/,/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return sen > 1e11 ? null : sen === 0 ? 0 : sign * sen;
}

const HEADS = {
  date: /^(transaction |trans\.? |txn |posting |entry |value )?date$|^tarikh/i,
  description: /desc|particular|detail|reference|keterangan|narrat|transaction$/i,
  out: /debit|withdraw|money out|dr amount|keluar/i,
  in: /credit|deposit|money in|cr amount|masuk/i,
  amount: /^(transaction )?amount|^amaun|^jumlah/i,
  balance: /balance|baki/i,
  drcr: /^(dr\s*[/|]\s*cr|cr\s*[/|]\s*dr|d\s*[/|]\s*[kc]|[kc]\s*[/|]\s*d|debit\s*[/|]\s*(credit|kredit)|(credit|kredit)\s*[/|]\s*debit|debit\s*[/|]?\s*kredit)(\s*(indicator|flag))?$/i,
};

const MARK: Record<string, -1 | 1> = {
  dr: -1, d: -1, db: -1, debit: -1, withdrawal: -1, keluar: -1, '-': -1,
  cr: 1, c: 1, k: 1, credit: 1, kredit: 1, deposit: 1, masuk: 1, '+': 1,
};
/** An amount that says its own direction. */
const SIGNED = /^\s*(?:(?:RM|MYR)\s*)?[+-]|[+-]\s*$|(?:CR|DR)\s*$/i;
const mark = (s: string): -1 | 1 | null => MARK[s.trim().replace(/\.$/, '').toLowerCase()] ?? null;

/** A column that says which way each amount went: named so, or holding nothing but words for money in and out. */
function markColumn(rows: string[][], headerRow: number): number | null {
  const head = rows[headerRow] ?? [];
  const below = rows.slice(headerRow + 1);
  const columns = Array.from({ length: Math.max(head.length, ...below.slice(0, 50).map((r) => r.length)) }, (_, i) => i);
  const named = columns.find((i) => HEADS.drcr.test((head[i] ?? '').trim()));
  return named ?? columns.find((i) => {
    const cells = below.map((r) => (r[i] ?? '').trim()).filter(Boolean);
    // A column of nothing but dashes is an empty column.
    return cells.some((c) => c !== '-') && cells.every((c) => mark(c) !== null);
  }) ?? null;
}

/** A first guess from the column names; the person can change every choice. */
export function guessMapping(rows: string[][]): Mapping {
  let headerRow = rows.slice(0, 30).findIndex(
    (r) => r.some((c) => HEADS.date.test(c.trim())) && r.some((c) => HEADS.out.test(c) || HEADS.in.test(c) || HEADS.amount.test(c.trim())),
  );
  if (headerRow < 0) headerRow = 0;
  const head = (rows[headerRow] ?? []).map((c) => c.trim());
  const find = (re: RegExp, not: number[] = []): number | null => {
    const i = head.findIndex((h, n) => !not.includes(n) && re.test(h));
    return i < 0 ? null : i;
  };
  const date = find(HEADS.date);
  const balance = find(HEADS.balance);
  const drcr = markColumn(rows, headerRow);
  const used = [date, balance, drcr].filter((x): x is number => x !== null);
  const out = find(HEADS.out, used);
  const inn = find(HEADS.in, out === null ? used : [...used, out]);
  const split = out !== null && inn !== null;
  const amount = split ? null : find(HEADS.amount, used);
  const money = [out, inn, amount].filter((x): x is number => x !== null);
  const description = find(HEADS.description, [...used, ...money]);
  const description2 = description === null ? null : find(HEADS.description, [...used, ...money, description]);
  const sample = date === null ? '' : (rows.slice(headerRow + 1).find((r) => (r[date] ?? '').trim() !== '')?.[date] ?? '');
  const dateFormat: DateFormat = DATE_FORMATS.find((f) => parseDate(sample, f.id))?.id ?? 'dmy';
  const mode = split || amount === null ? 'split' : 'signed';
  return { headerRow, date, description, description2, mode, amount, out, in: inn, balance, drcr: mode === 'signed' ? drcr : null, dateFormat };
}

export const mappingReady = (m: Mapping): boolean =>
  m.date !== null && (m.mode === 'signed' ? m.amount !== null : m.out !== null && m.in !== null);

const clean = (s: string): string => s.replace(/[\p{Cc}\s]+/gu, ' ').trim();

export function preview(rows: string[][], m: Mapping): Preview {
  const out: Preview = { lines: [], problems: [], skipped: 0 };
  if (!mappingReady(m)) return out;
  const cell = (r: string[], i: number | null): string => (i === null ? '' : (r[i] ?? ''));
  // With one amount column, a column of DR and CR that is left out would record money paid out as money received. Unless the
  // amounts carry their own minus: then such a column may be about the balance and can be left out, but the amounts without a
  // sign are still asked about.
  const marks = m.mode === 'signed' ? markColumn(rows, m.headerRow) : null;
  const minus = m.mode === 'signed'
    && rows.some((r, i) => i > m.headerRow && parseDate(cell(r, m.date), m.dateFormat) !== null && (parseAmount(cell(r, m.amount)) ?? 0) < 0);
  const leftOut = marks !== null && (m.drcr ?? null) === null;
  const name = marks === null ? '' : clean(cell(rows[m.headerRow] ?? [], marks)).slice(0, 30) || `column ${marks + 1}`;
  const mustChoose = marks !== null && marks !== (m.drcr ?? null) && !(leftOut && minus);
  if (mustChoose) out.problems.push({ line: 0, why: `the file says money in or out in "${name}": choose it as the DR/CR column` });
  // A dated amount without its own sign, where no amount has a minus or a DR/CR column is left out: it could go either way.
  let unsigned = false;
  let signed = false;
  // What to do when a minus and the DR/CR column do not fit each other.
  const either = 'If that column says whether the balance is overdrawn, choose no DR/CR column. If it says which way the money went, open the file, '
    + 'take the minus off each line that has one, mark that line DR (money out) or CR (money in, as for a refunded charge), and upload it again';
  rows.forEach((r, index) => {
    if (index <= m.headerRow) return;
    const line = index + 1;
    const date = parseDate(cell(r, m.date), m.dateFormat);
    let amount: number | null;
    if (m.mode === 'signed') {
      amount = parseAmount(cell(r, m.amount));
      if (amount && (m.drcr ?? null) !== null) {
        const way = mark(cell(r, m.drcr!));
        // An amount with its own minus is never turned into money in. Where amounts carry their own sign, one without a minus
        // is never turned into money out either.
        if (date && way === 1 && amount < 0) {
          out.problems.push({ line, why: `the amount has a minus but the DR/CR column says money in. ${either}` });
          return;
        }
        if (date && way === -1 && amount > 0 && (/\+|CR\s*$/i.test(cell(r, m.amount)) || minus)) {
          out.problems.push({ line, why: `the DR/CR column says money out, this amount has no minus and others have one. ${either}` });
          return;
        }
        amount = way === null ? null : way * Math.abs(amount);
      } else if (amount && date) {
        if (SIGNED.test(cell(r, m.amount))) signed = true;
        else {
          unsigned = true;
          if (m.allWay) amount = (m.allWay === 'out' ? -1 : 1) * Math.abs(amount);
        }
      }
    } else {
      const paid = parseAmount(cell(r, m.out));
      const got = parseAmount(cell(r, m.in));
      if (paid === null || got === null) amount = null;
      else if (paid !== 0 && got !== 0) {
        if (date) out.problems.push({ line, why: 'has both money out and money in' });
        else out.skipped += 1;
        return;
      } else amount = got !== 0 ? Math.abs(got) : paid === 0 ? 0 : -Math.abs(paid);
    }
    if (!date) {
      // A total or a heading has no date. A row that looks dated but cannot be read is a problem.
      if (amount && /\d/.test(cell(r, m.date))) out.problems.push({ line, why: `cannot read the date "${clean(cell(r, m.date)).slice(0, 30)}"` });
      else out.skipped += 1;
      return;
    }
    if (amount === null) {
      out.problems.push({ line, why: 'cannot read the amount' });
      return;
    }
    if (amount === 0) {
      out.skipped += 1;
      return;
    }
    const description = clean([cell(r, m.description), cell(r, m.description2)].filter(Boolean).join(' ')).slice(0, 200);
    const balance = cell(r, m.balance).trim() === '' ? null : parseAmount(cell(r, m.balance));
    out.lines.push({ line, date, description, amount_sen: amount, ...(balance === null ? {} : { balance_sen: balance }) });
  });
  if (!mustChoose && unsigned && (m.allWay || !minus || leftOut)) {
    out.askWay = true;
    out.askRest = signed;
    if (!m.allWay) {
      out.problems.push({ line: 0, why: leftOut
        ? `if "${name}" says which way each amount went, choose it as the DR/CR column. If it is about the balance, say which way the amounts without + or - go`
        : 'nothing says which amounts are money out: choose the column that says it, or say that every line is money in (or out)' });
    }
  }
  if (out.lines.length > MAX_ROWS) out.problems.push({ line: 0, why: `more than ${MAX_ROWS} lines` });
  return out;
}
