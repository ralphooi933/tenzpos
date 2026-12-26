import { describe, expect, it } from 'vitest';
import { guessMapping, MAX_BYTES, parseAmount, parseDate, preview, readGrid } from '../../src/backoffice/services/statementCsv';
import { bookCsv } from '../../src/backoffice/ui/books/CashBook';

const grid = (text: string) => readGrid(new TextEncoder().encode(text));
const read = (text: string) => {
  const rows = grid(text);
  return { map: guessMapping(rows), found: preview(rows, guessMapping(rows)) };
};

describe('dates and amounts are taken only in exact shapes', () => {
  it('reads dates', () => {
    expect(parseDate('31/12/2026', 'dmy')).toBe('2026-12-31');
    expect(parseDate('1-2-26', 'dmy')).toBe('2026-02-01');
    expect(parseDate('05/01/2026 14:22:01', 'dmy')).toBe('2026-01-05');
    expect(parseDate('2026-12-31', 'ymd')).toBe('2026-12-31');
    expect(parseDate('20261231', 'ymd')).toBe('2026-12-31');
    expect(parseDate('31 Dec 2026', 'dMy')).toBe('2026-12-31');
    expect(parseDate('03-March-26', 'dMy')).toBe('2026-03-03');
    for (const bad of ['31/02/2026', '12/31/2026', '1/2', '=1+1', '31/12/2026x', '1/2-2026', '', '01/01/1999'])
      expect(parseDate(bad, 'dmy'), bad).toBeNull();
  });

  it('reads amounts', () => {
    expect(parseAmount('1,234.56')).toBe(123456);
    expect(parseAmount('RM 10')).toBe(1000);
    expect(parseAmount('10.5+')).toBe(1050);
    expect(parseAmount('10.00-')).toBe(-1000);
    expect(parseAmount('-10.00')).toBe(-1000);
    expect(parseAmount('12.00 DR')).toBe(-1200);
    expect(parseAmount('12.00CR')).toBe(1200);
    expect(parseAmount('.50')).toBe(50);
    expect(parseAmount('')).toBe(0);
    for (const bad of ['=1', '1e5', '1.234', '12,34.00', 'abc', '--5', '-5-', '+-5', '(5)', '99999999999999'])
      expect(parseAmount(bad), bad).toBeNull();
  });
});

describe('the column matching', () => {
  it('guesses a statement with money out and in columns, after some headings', () => {
    const { map, found } = read(
      'Account,1234\nTransaction Date,Transaction Description,Debit,Credit,Balance\n01/12/2026,"ATM, KL",50.00,,950.00\n02/12/2026,TRANSFER,,"1,000.00","1,950.00"\n,Total,50.00,1000.00,\n',
    );
    expect(map).toMatchObject({ headerRow: 1, date: 0, description: 1, mode: 'split', out: 2, in: 3, balance: 4, dateFormat: 'dmy' });
    expect(found.problems).toEqual([]);
    expect(found.skipped).toBe(1);
    expect(found.lines).toEqual([
      { line: 3, date: '2026-12-01', description: 'ATM, KL', amount_sen: -5000, balance_sen: 95000 },
      { line: 4, date: '2026-12-02', description: 'TRANSFER', amount_sen: 100000, balance_sen: 195000 },
    ]);
  });

  it('guesses one signed amount column (the Maybank shape)', () => {
    const { map, found } = read('Entry Date,Transaction Description,Transaction Amount,Statement Balance\n01 Dec 2026,SALE,25.00+,125.00+\n02 Dec 2026,FEE,1.00-,124.00+\n');
    expect(map).toMatchObject({ mode: 'signed', amount: 2, balance: 3, dateFormat: 'dMy' });
    expect(found.lines.map((l) => l.amount_sen)).toEqual([2500, -100]);
  });

  it.each([
    ['Dr/Cr', 'DR', 'CR'], ['D/K', 'D', 'K'], ['Type', 'DR', 'CR'], ['', 'D', 'C'], ['Dr/Cr', 'Debit', 'Credit'], ['Debit/Credit', 'Debit', 'Credit'],
    ['Type', 'Debit', 'Credit'], ['Transaction Type', 'Debit', 'Credit'], ['Jenis', 'Debit', 'Kredit'], ['Indicator', 'Withdrawal', 'Deposit'], ['+/-', '-', '+'],
  ])('a column "%s" holding %s and %s decides which way, whatever its heading', (head, out, into) => {
    const { found } = read(`Date,Description,Amount,${head}\n01/12/2026,Rent,10.00,${out}\n02/12/2026,Sale,5.00,${into}\n`);
    expect(found.problems).toEqual([]);
    expect(found.lines.map((l) => l.amount_sen)).toEqual([-1000, 500]);
  });

  it('asks which way when nothing in the file says it', () => {
    const rows = grid('Date,Description,Amount,Note\n01/12/2026,Rent,10.00,-\n02/12/2026,Sale,5.00,-\n');
    const map = guessMapping(rows);
    expect(preview(rows, map).askWay).toBe(true);
    expect(preview(rows, map).problems.map((p) => p.line)).toEqual([0]);
    expect(preview(rows, { ...map, allWay: 'out' })).toMatchObject({ problems: [], lines: [{ amount_sen: -1000 }, { amount_sen: -500 }] });
    // Marked only as money in: the unmarked ones are not guessed to be money in too.
    expect(read('Date,Description,Amount\n01/12/2026,a,10.00\n02/12/2026,b,5.00 CR\n').found.askWay).toBe(true);
  });

  it('says what it cannot read instead of guessing, and never carries control characters', () => {
    const { found } = read('Date,Description,Amount\n01/12/2026,a,abc\n31/02/2026,b,5.00\n01/12/2026,"c\nd\u0007e",-5.00\n,Opening balance,\n');
    expect(found.problems.map((p) => p.line)).toEqual([2, 3]);
    expect(found.lines).toMatchObject([{ description: 'c d e' }]);
    expect(found.skipped).toBe(1);
  });

  it('limits the file', () => {
    expect(() => readGrid(new Uint8Array(MAX_BYTES + 1))).toThrow(/too big/);
    expect(() => readGrid(new Uint8Array([80, 75, 0, 0]))).toThrow(/not a CSV/);
    expect(() => grid('a\n'.repeat(6000))).toThrow(/too many lines/);
    expect(() => grid(`${'a,'.repeat(50)}\n`)).toThrow(/too many columns/);
    expect(() => grid('"open')).toThrow(/never closed/);
    expect(() => grid('')).toThrow(/empty/);
  });

  it('never exports a formula', () => {
    const csv = bookCsv({ openingSen: 0, rows: [{ date: '2026-12-01', memo: '=HYPERLINK("x")', inSen: 100, outSen: 0, balanceSen: 100 }] });
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe('a CR/DR column that is about the balance', () => {
  const csv = (heading: string) => `Date,Description,Amount,Balance,${heading}\n01/12/2026,Rent,-10.00,90.00,CR\n02/12/2026,Sale,5.00,95.00,CR\n`;
  it.each(['CR/DR', 'Balance Type', ''])('never turns a minus amount into money in (heading "%s")', (heading) => {
    const { found } = read(csv(heading));
    expect(found.lines.some((r) => r.amount_sen === 1000)).toBe(false);
    if (!found.problems.length) expect(found.lines.map((r) => r.amount_sen)).toEqual([-1000, 500]);
  });
  it('can be left out when the amounts have their own signs, saying which way the others go', () => {
    const rows = grid(csv('CR/DR'));
    const map = { ...guessMapping(rows), drcr: null };
    expect(preview(rows, map)).toMatchObject({ askWay: true, askRest: true, problems: [{ line: 0 }] });
    const found = preview(rows, { ...map, allWay: 'in' });
    expect(found.problems).toEqual([]);
    expect(found.lines.map((r) => r.amount_sen)).toEqual([-1000, 500]);
  });
});

describe('signed amounts beside a DR/CR column', () => {
  it('asks when a line with no minus would be turned into money paid: the DR may belong to an overdrawn balance', () => {
    const { found } = read('Date,Description,Amount,Balance,CR/DR\n01/12/2026,Rent,-10.00,-90.00,DR\n02/12/2026,Sale,5.00,-85.00,DR\n');
    expect(found.problems.map((p) => p.line)).toContain(3);
  });
  it('asks when a plus or a CR amount is marked as money out', () => {
    for (const amount of ['+5.00', '5.00 CR']) {
      const { found } = read(`Date,Description,Amount,DR/CR\n01/12/2026,Sale,${amount},DR\n`);
      expect(found.problems.length, amount).toBeGreaterThan(0);
    }
  });
  it.each([
    ['DR/CR beside plain amounts', 'Date,Description,Amount,DR/CR\n01/12/2026,Rent,10.00,DR\n02/12/2026,Sale,5.00,CR\n', [-1000, 500]],
    ['minus and DR agree', 'Date,Description,Amount,DR/CR\n01/12/2026,Rent,-10.00,DR\n02/12/2026,Sale,5.00,CR\n', [-1000, 500]],
  ])('still reads %s', (_, csv, want) => {
    const { found } = read(csv);
    expect(found.problems).toEqual([]);
    expect(found.lines.map((r) => r.amount_sen)).toEqual(want);
  });
});

describe('a DR/CR column that says the way, with one amount printed with a minus', () => {
  const file = (reversed: string) => `Date,Description,Amount,DR/CR\n01/12/2026,TNB,125.00,DR\n02/12/2026,RENT,800.00,DR\n${reversed}\n04/12/2026,SALE,30.00,CR\n`;
  const csv = file('03/12/2026,FEE REVERSED,-2.00,DR');
  it('is not read with a guess', () => { expect(read(csv).found.problems.length).toBeGreaterThan(0); });
  it('left out, the column is named and nothing is read as money in without asking', () => {
    const rows = grid(csv);
    const found = preview(rows, { ...guessMapping(rows), drcr: null });
    expect(found.askWay).toBe(true);
    expect(found.problems.map((p) => p.why)).toEqual([expect.stringContaining('if "DR/CR" says which way each amount went, choose it')]);
  });
  it('is read right after doing what the message says', () => {
    expect(read(csv).found.problems[0]!.why).toContain('take the minus off');
    const fixed = read(file('03/12/2026,FEE REVERSED,2.00,CR')).found;
    expect(fixed.problems).toEqual([]);
    expect(fixed.lines.map((l) => l.amount_sen)).toEqual([-12500, -80000, 200, 3000]);
  });
  it('the answer about amounts without a sign never turns one with its own sign', () => {
    const rows = grid('Date,Description,Amount\n01/12/2026,a,10.00\n02/12/2026,b,5.00 CR\n');
    expect(preview(rows, { ...guessMapping(rows), allWay: 'out' }).lines.map((l) => l.amount_sen)).toEqual([-1000, 500]);
  });
});

it('5,000 lines with a DR/CR column are previewed in a moment', () => {
  const rows = grid(`Date,Description,Amount,DR/CR,Balance\n${Array.from({ length: 5000 }, (_, i) => `01/12/2026,PAYMENT ${i},${i % 90}.50,${i % 5 ? 'DR' : 'CR'},100.00`).join('\n')}\n`);
  const map = guessMapping(rows);
  preview(rows, map);
  const from = performance.now();
  expect(preview(rows, map).lines).toHaveLength(5000);
  expect(performance.now() - from).toBeLessThan(200);
});
