/*
 * Text the printer's own font cannot show (Chinese, Tamil, Arabic script, emoji). Such text is printed as a picture, but it is
 * laid out by the same column maths as ASCII text: every character that needs a picture is swapped for placeholder code units,
 * one per printer column, so wrapping and price columns work on string length. `segments` turns a laid-out line back into the
 * pieces to draw on the column grid. Pure: drawing is in counter/printing/textImages.ts.
 */

export type PrintLanguage = 'auto' | 'image' | 'text';

/** Stands for the second and later columns of a wide character. A line is never broken just before one. */
export const FILLER = '\uF8FF';
const FIRST = 0xe000;
const LAST = 0xf7ff;

const PLACEHOLDER = /[\uE000-\uF8FF]/;
/** True when a laid-out line holds text that must be drawn. */
export const needsImage = (line: string): boolean => PLACEHOLDER.test(line);

const WIDE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u0900-\u0DFF\u3000-\u303F\uFF00-\uFF60\uFFE0-\uFFE6]/u;

/** Printer columns (12 dots each) one character takes when drawn. */
export const columnsOf = (grapheme: string): 1 | 2 => (WIDE.test(grapheme) ? 2 : 1);

export interface Segment {
  text: string;
  /** First column (0-based). */
  col: number;
  /** Most columns the drawing may take; wider text is squeezed. */
  maxCols: number;
  /** left: starts at col. right: ends at the paper's edge. center: in the middle of the paper. */
  align: 'left' | 'right' | 'center';
}

/** A price, quantity or point count at the right edge of a full line. */
const TRAILING_AMOUNT = / (-?(?:RM ?)?[\d,]*\d(?:\.\d{2})?)$/;

export interface TextEncoderForPrinter {
  /** Printable ASCII stays; everything else becomes placeholders. */
  encode(text: string): string;
  /** The line as people read it. */
  decode(line: string): string;
  segments(line: string, width: number): Segment[];
}

/** `ascii` turns a character into printer-safe ASCII, with `?` for what it cannot show (toPrinterAscii). */
export function createTextEncoder(ascii: (s: string) => string): TextEncoderForPrinter {
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const table: string[] = [];
  const codes = new Map<string, string>();

  const encode = (text: string): string => {
    let out = '';
    for (const { segment: g } of graphemes.segment(text)) {
      const a = ascii(g);
      // Control bytes and line breaks keep their old treatment; lone direction marks and the like print nothing.
      if (!a.includes('?') || g.includes('?') || /^[\p{Cc}]+$/u.test(g)) out += a;
      else if (/^[\p{Cf}]+$/u.test(g)) continue;
      else {
        let code = codes.get(g);
        if (code === undefined) {
          if (FIRST + table.length > LAST) {
            out += '?';
            continue;
          }
          code = String.fromCharCode(FIRST + table.length);
          table.push(g);
          codes.set(g, code);
        }
        out += code + FILLER.repeat(columnsOf(g) - 1);
      }
    }
    return out;
  };

  const decode = (line: string): string =>
    line.replace(/[\uE000-\uF8FF]/g, (c) => (c === FILLER ? '' : (table[c.charCodeAt(0) - FIRST] ?? '')));

  const segments = (line: string, width: number): Segment[] => {
    const trimmed = line.trimEnd();
    const lead = trimmed.length - trimmed.trimStart().length;
    const trail = width - trimmed.length;
    if (trimmed === '') return [];
    // Padded evenly on both sides: a centred line. Drawn widths differ from the column estimate, so centre the drawing itself.
    if (lead > 0 && trail > 0 && Math.abs(lead - trail) <= 1 && !/ {2}/.test(trimmed.trim())) {
      return [{ text: decode(trimmed.trim()), col: 0, maxCols: width, align: 'center' }];
    }
    const parts: Array<{ raw: string; col: number }> = [];
    for (const m of trimmed.matchAll(/(?:[^ ]| (?! ))+/g)) {
      const skip = m[0].startsWith(' ') ? 1 : 0;
      parts.push({ raw: m[0].slice(skip), col: m.index + skip });
    }
    // A full line can leave a single space before its amount: still split, so the amount sits on the right edge.
    const last = parts[parts.length - 1]!;
    if (trimmed.length === width) {
      const amount = TRAILING_AMOUNT.exec(last.raw);
      if (amount) {
        parts[parts.length - 1] = { raw: last.raw.slice(0, amount.index), col: last.col };
        parts.push({ raw: amount[1]!, col: width - amount[1]!.length });
      }
    }
    return parts.map((p, i): Segment => {
      const end = p.col + p.raw.length;
      if (end >= width && p.col > 0) {
        const before = i > 0 ? parts[i - 1]!.col + parts[i - 1]!.raw.length : 0;
        return { text: decode(p.raw), col: p.col, maxCols: width - before, align: 'right' };
      }
      return { text: decode(p.raw), col: p.col, maxCols: (parts[i + 1]?.col ?? width) - p.col, align: 'left' };
    });
  };

  return { encode, decode, segments };
}
