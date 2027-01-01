// The help articles and scripted answers: plain Markdown files bundled with the app, so they work offline, and what of them
// fits the reader (version and role).
import { CATALOG, ringgit, TRIAL_DAYS } from '../../supabase/functions/_shared/billing/catalog';

export type HelpRun = 'solo' | 'hosted' | 'selfhost';
export type HelpEdition = 'full' | 'event';
export type HelpRole = 'cashier' | 'manager' | 'owner';

export interface Reader {
  run: HelpRun;
  edition: HelpEdition;
  role: HelpRole;
  /** A manager limited to a role sees only articles for what it includes. Unset: not limited. */
  permissions?: readonly string[];
}

export interface Doc {
  id: string;
  title: string;
  /** The screens whose "?" opens it: back office paths, and counter:<screen>. */
  screens: string[];
  show: HelpRun[];
  edition: HelpEdition[];
  role: HelpRole;
  /** Any one of these is enough for a limited manager. */
  permission: string[];
  keywords: string[];
  body: string;
  /** Scripted answers only: the article with the full steps. */
  article?: string;
  /** Scripted answers only: for people new to a till. */
  topic?: string;
  /** A "How do I…" page, and the back-office page it is done on. */
  guide?: boolean;
  go?: string;
  button?: string;
}

const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const PRICES: Record<string, string> = {
  starter: ringgit(CATALOG.starter.amountSen),
  pro: ringgit(CATALOG.pro.amountSen),
  books: ringgit(CATALOG.books.amountSen),
  books_plus: ringgit(CATALOG.books_plus.amountSen),
  event: ringgit(CATALOG.event.amountSen),
  trial: String(TRIAL_DAYS),
};

export function parseDoc(id: string, text: string): Doc {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`help/${id}: no front matter`);
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const show = list(meta.show?.replace(/\s+/g, ',')) as HelpRun[];
  const edition = list(meta.edition?.replace(/\s+/g, ',')) as HelpEdition[];
  return {
    id,
    title: meta.title ?? id,
    screens: list(meta.screens),
    show: show.length ? show : ['solo', 'hosted', 'selfhost'],
    edition: edition.length ? edition : ['full', 'event'],
    role: (meta.role as HelpRole | undefined) ?? 'cashier',
    permission: list(meta.permission),
    keywords: list(meta.keywords).map((k) => k.toLowerCase()),
    body: m[2]!.replace(/\{\{(\w+)\}\}/g, (_x, name: string) => PRICES[name] ?? `{{${name}}}`).trim(),
    ...(meta.article ? { article: meta.article } : {}),
    ...(meta.topic ? { topic: meta.topic } : {}),
    ...(meta.go ? { go: meta.go, button: meta.button ?? 'Take me there' } : {}),
  };
}

const load = (files: Record<string, string>): Doc[] =>
  Object.entries(files)
    .map(([path, text]) => parseDoc(path.slice(path.lastIndexOf('/') + 1, -3), text))
    .sort((a, b) => a.title.localeCompare(b.title));

const GUIDES = load(import.meta.glob('./guides/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>).map((d) => ({ ...d, guide: true }));
export const ARTICLES: Doc[] = [
  ...GUIDES,
  ...load(import.meta.glob('./articles/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>),
];
export const ANSWERS = load(import.meta.glob('./answers/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>);

const RANK: Record<HelpRole, number> = { cashier: 0, manager: 1, owner: 2 };

export function fits(d: Doc, r: Reader): boolean {
  if (!d.show.includes(r.run) || !d.edition.includes(r.edition) || RANK[r.role] < RANK[d.role]) return false;
  if (r.role === 'manager' && r.permissions && d.permission.length > 0) return d.permission.some((p) => r.permissions!.includes(p));
  return true;
}

/** Whether a `::: solo owner` block is for this reader: words of one kind are alternatives, each kind named must match. */
function blockFits(words: string[], r: Reader): boolean {
  const runs = words.filter((w) => w === 'solo' || w === 'hosted' || w === 'selfhost');
  const editions = words.filter((w) => w === 'full' || w === 'event');
  const roles = words.filter((w) => w === 'owner' || w === 'manager');
  return (
    (runs.length === 0 || runs.includes(r.run)) &&
    (editions.length === 0 || editions.includes(r.edition)) &&
    (roles.length === 0 || roles.some((w) => RANK[r.role] >= RANK[w as HelpRole]))
  );
}

/** The body without the blocks meant for someone else (and without the markers). Blocks may be inside blocks. */
export function bodyFor(body: string, r: Reader): string {
  const open: boolean[] = [];
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = /^:::\s*(.*)$/.exec(line);
    if (m) {
      const words = m[1]!.trim().split(/\s+/).filter(Boolean);
      if (words.length) open.push(blockFits(words, r));
      else open.pop();
      continue;
    }
    if (open.every(Boolean)) out.push(line);
  }
  return out.join('\n').trim();
}

export const articlesFor = (r: Reader): Doc[] => ARTICLES.filter((d) => fits(d, r));
export const answersFor = (r: Reader): Doc[] => ANSWERS.filter((d) => fits(d, r));

/** The article of one screen's "?", if the reader has one. */
export const articleForScreen = (screen: string, r: Reader): Doc | undefined => articlesFor(r).find((d) => d.screens.includes(screen));
