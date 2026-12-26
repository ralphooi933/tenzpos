// Questions the help could not answer, kept for the operator to write better answers. Hosted shops only. Names, numbers and
// addresses are taken out on the device: a word is kept only when it is one the help itself uses (or a common one below),
// so a person's or a shop's name never leaves. They wait here while offline.
import { ANSWERS, ARTICLES } from './content';
import { words } from './search';

export const QUESTION_MAX = 160;
export const QUEUE_MAX = 20;
const KEY = 'tenzpos-help-questions';

/** Common words of questions, English and Malay, that the articles may not use. */
const COMMON =
  'how why what when where can cannot cant wont doesnt dont not does did is are was i my me we you the a an to of in on for with from and or but if it this that there ' +
  'work working fail failed error wrong broken stuck slow missing gone lost show shows showing see find change make set get use add remove delete open close stop start send ' +
  'help problem please need want after before again only still already new old all one two more less same other many ' +
  'tak x tidak boleh nak macam mana bagaimana kenapa sebab saya kami kita awak ini itu ni tu ada tiada dah sudah belum lagi buka tutup hilang rosak salah masalah tolong guna ' +
  'jadi keluar masuk naik turun semua baru lama satu dua di ke dari untuk dengan dan atau kalau bila apa siapa ' +
  'grab foodpanda shopee lazada tng boost grabpay maybank duitnow whatsapp telegram excel pdf wifi internet android iphone ipad laptop computer phone scanner barcode scale drawer label sticker sms';

let vocabulary: Set<string> | null = null;
function known(): Set<string> {
  vocabulary ??= new Set([...[...ARTICLES, ...ANSWERS].flatMap((d) => words(`${d.title} ${d.keywords.join(' ')} ${d.body}`)), ...words(COMMON)]);
  return vocabulary;
}

/** The question without anything personal: unknown words, numbers, emails and links become "_". */
export function scrubQuestion(text: string): string {
  const out: string[] = [];
  const cleaned = text
    .slice(0, 1000)
    .replace(/\S*@\S*/g, ' _ ')
    .replace(/(https?:\/\/|www\.)\S+/gi, ' _ ');
  for (const w of words(cleaned)) {
    const keep = !/\p{N}/u.test(w) && known().has(w) ? w : '_';
    if (keep !== '_' || out[out.length - 1] !== '_') out.push(keep);
  }
  let q = out.join(' ');
  if (q.length > QUESTION_MAX) q = q.slice(0, QUESTION_MAX).replace(/\s+\S*$/, '');
  // Nothing but blanks says nothing.
  return out.some((w) => w !== '_') ? q : '';
}

export type SendQuestion = (question: string) => Promise<unknown>;

function read(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-QUEUE_MAX) : [];
  } catch {
    return [];
  }
}
function write(q: string[]): void {
  try {
    if (q.length) localStorage.setItem(KEY, JSON.stringify(q.slice(-QUEUE_MAX)));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage is full or blocked: the question is simply not kept.
  }
}

let flushing = false;
/** Sends what is waiting, when there is a connection. A failure leaves it for next time. */
export async function flushQuestions(send: SendQuestion): Promise<void> {
  if (flushing || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  flushing = true;
  try {
    for (let q = read(); q.length > 0; q = read()) {
      await send(q[0]!);
      write(read().slice(1));
    }
  } catch {
    // Kept.
  } finally {
    flushing = false;
  }
}

/** `send` null: this shop sends nothing (Solo, self-hosted, or not signed in), and nothing is kept either. */
export function recordQuestion(text: string, send: SendQuestion | null): void {
  if (!send) return;
  const q = scrubQuestion(text);
  if (!q) return;
  const waiting = read();
  if (!waiting.includes(q)) write([...waiting, q]);
  void flushQuestions(send);
}
