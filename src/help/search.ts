// Finding answers: plain word matching that forgives misspellings and knows the common Malay words. No AI, no network.
import { bodyFor, type Doc, type Reader } from './content';

/** Words that say nothing about what is asked. */
const STOP = new Set(
  ('a an and are as at be can cannot cant do does dont for from get got have how i if in is it its me my no not of on or our please so ' +
    'that the then there this to was we what when where why will with wont you your tak x saya aku awak nak macam mana bagaimana boleh ada yang di ke ni ini itu untuk dan')
    .split(' '),
);

/** Malay words people type, and the English the articles use. */
const MALAY: Record<string, string> = {
  pencetak: 'printer', cetak: 'print', resit: 'receipt', jualan: 'sale', jual: 'sell', bayar: 'pay', bayaran: 'payment', tunai: 'cash', duit: 'cash',
  stok: 'stock', barang: 'item', harga: 'price', pekerja: 'staff', staf: 'staff', ahli: 'member', pelanggan: 'customer', meja: 'table',
  tempahan: 'preorder', syif: 'shift', laporan: 'report', tetapan: 'settings', diskaun: 'discount', baucar: 'voucher', cukai: 'tax', dapur: 'kitchen',
  pembekal: 'supplier', bil: 'bill', lupa: 'forgot', tambah: 'add', padam: 'delete', sandaran: 'backup', pulangan: 'refund', batal: 'cancel', peranti: 'device',
};

export const words = (text: string): string[] => text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How many single-letter slips a word of this length may have. */
const slack = (n: number): number => (n >= 8 ? 2 : n >= 4 ? 1 : 0);

/** Damerau-Levenshtein (a swap of two neighbours is one slip). */
function distance(a: string, b: string): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      row.push(d);
    }
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/** Whether what was typed means this word. */
export function like(typed: string, word: string): boolean {
  if (typed === word || typed === `${word}s` || `${typed}s` === word) return true;
  const n = slack(Math.min(typed.length, word.length));
  // A slip in the first letter is rare, and allowing it makes "cash" of "wash".
  return n > 0 && typed[0] === word[0] && Math.abs(typed.length - word.length) <= n && distance(typed, word) <= n;
}

/** The words asked about: each with its English form, without the empty ones. */
export function queryWords(query: string): string[][] {
  return words(query)
    .filter((w) => !STOP.has(w))
    .map((w) => (MALAY[w] ? [w, MALAY[w]!] : [w]));
}

/** Scripted answers whose keywords the question holds, best first. */
export function matchAnswers(query: string, answers: Doc[]): Doc[] {
  const asked = words(query);
  const meant = queryWords(query);
  const has = (w: string) => meant.some((forms) => forms.some((f) => like(f, w))) || asked.includes(w);
  return answers
    .map((a) => {
      // A keyword of several words counts when all of them are there, and counts for more.
      const score = a.keywords.reduce((sum, k) => {
        const parts = words(k).filter((p) => !STOP.has(p));
        return parts.length > 0 && parts.every(has) ? sum + parts.length : sum;
      }, 0);
      return { a, score };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .map((x) => x.a);
}

/** Articles for a search: a hit in the title or keywords, or every word in the text. */
export function searchArticles(query: string, articles: Doc[], reader: Reader): Doc[] {
  const meant = queryWords(query);
  if (meant.length === 0) return [];
  return articles
    .map((d) => {
      const title = words(d.title);
      const keys = d.keywords.flatMap(words);
      const body = words(bodyFor(d.body, reader));
      let score = 0;
      let strong = false;
      let found = 0;
      for (const forms of meant) {
        const hit = (pool: string[]) => forms.some((f) => pool.some((w) => like(f, w) || (f.length >= 3 && w.startsWith(f))));
        const inTitle = hit(title);
        const inKeys = hit(keys);
        const inBody = hit(body);
        if (inTitle || inKeys || inBody) found++;
        strong ||= inTitle || inKeys;
        score += (inTitle ? 5 : 0) + (inKeys ? 3 : 0) + (inBody ? 1 : 0);
      }
      const enough = found === meant.length || (strong && found * 2 >= meant.length);
      return { d, score: enough ? score : 0 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.d);
}
