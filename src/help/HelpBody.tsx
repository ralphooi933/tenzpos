// Help itself: this screen's article, search, the common questions and every article. Used by the in-app panel and by the
// public help page.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Icon, inputClass } from '../ui';
import { answersFor, articleForScreen, articlesFor, bodyFor, type Doc, type Reader } from './content';
import { Markdown } from './Markdown';
import { flushQuestions, recordQuestion, type SendQuestion } from './questions';
import { matchAnswers, searchArticles } from './search';
import { supportLinks, type SupportLink } from './support';

const row = 'flex min-h-12 w-full items-center rounded-xl border border-line bg-surface px-4 py-2 text-left text-base font-medium text-ink hover:bg-raised';
const chip = 'min-h-11 rounded-full border border-line bg-surface px-4 py-2 text-left text-sm font-medium text-ink hover:bg-raised';

function Contact({ links }: { links: SupportLink[] }) {
  if (links.length === 0) return null;
  return (
    <div className="mt-4 rounded-xl border border-line bg-surface p-4">
      <p className="font-semibold text-ink">Contact support</p>
      {links.map((l) => (
        <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className="mt-2 flex min-h-11 items-center text-live underline">
          {l.label}
        </a>
      ))}
    </div>
  );
}

function Questions({ title, docs, open }: { title: string; docs: Doc[]; open: (d: Doc) => void }) {
  if (docs.length === 0) return null;
  return (
    <>
      <h2 className="mt-5 text-base font-bold text-ink">{title}</h2>
      <div className="mt-2 flex flex-wrap gap-2">
        {docs.map((a) => (
          <button key={a.id} type="button" onClick={() => open(a)} className={chip}>
            {a.title}
          </button>
        ))}
      </div>
    </>
  );
}

type View = { kind: 'home' } | { kind: 'doc'; doc: Doc };

export interface HelpBodyProps {
  reader: Reader;
  /** The screen the "?" was pressed on: its article shows first. */
  screen?: string;
  /** Unset or null: unanswered questions are not kept. */
  send?: SendQuestion | null;
  links?: SupportLink[];
  /** Opens a back-office page. Unset where there is none to open (the counter, the public help page). */
  onGo?: (path: string) => void;
}

export function HelpBody({ reader, screen, send = null, links = supportLinks(), onGo }: HelpBodyProps) {
  const [query, setQuery] = useState('');
  const own = screen ? articleForScreen(screen, reader) : undefined;
  const [view, setView] = useState<View>(own ? { kind: 'doc', doc: own } : { kind: 'home' });
  /** The question the person said the results do not answer. */
  const [gaveUp, setGaveUp] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!send) return;
    const retry = () => void flushQuestions(send);
    retry();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [send]);

  const articles = articlesFor(reader);
  const answers = answersFor(reader);
  const guides = articles.filter((d) => d.guide);
  const asked = query.trim();
  const scripted = asked ? matchAnswers(asked, answers).slice(0, 1) : [];
  const found = asked ? searchArticles(asked, articles, reader).slice(0, 8) : [];
  const nothing = asked !== '' && scripted.length === 0 && found.length === 0;

  const show = (next: View) => {
    setView(next);
    top.current?.scrollIntoView?.({ block: 'start' });
  };
  const open = (doc: Doc) => show({ kind: 'doc', doc });

  function ask(e: FormEvent) {
    e.preventDefault();
    if (!asked) return;
    show({ kind: 'home' });
    if (nothing) recordQuestion(asked, send);
  }
  function giveUp() {
    recordQuestion(asked, send);
    setGaveUp(asked);
  }

  const doc = view.kind === 'doc' ? view.doc : null;
  const full = doc?.article ? articles.find((a) => a.id === doc.article) : undefined;

  return (
    <div ref={top}>
      <form role="search" onSubmit={ask} className="flex gap-2">
        <input
          type="search"
          aria-label="Search help"
          placeholder="Type your question, such as: refund"
          value={query}
          maxLength={200}
          onChange={(e) => {
            setQuery(e.target.value);
            setView({ kind: 'home' });
          }}
          className={`${inputClass} min-w-0 flex-1 text-base`}
        />
        <button type="submit" className={chip}>
          Search
        </button>
      </form>

      {doc ? (
        <article className="mt-3">
          <button type="button" onClick={() => show({ kind: 'home' })} className="min-h-11 text-sm font-semibold text-live underline">
            All help
          </button>
          <h2 className="mt-1 text-xl font-bold text-ink">{doc.title}</h2>
          <Markdown text={bodyFor(doc.body, reader)} />
          {doc.go && onGo ? (
            <Button variant="primary" onClick={() => onGo(doc.go!)} className="mt-3 w-full">
              {doc.button}
            </Button>
          ) : null}
          {full && full.id !== doc.id ? (
            <button type="button" onClick={() => open(full)} className={`${row} mt-3`}>
              Read more: {full.title}
            </button>
          ) : null}
        </article>
      ) : asked ? (
        <div className="mt-3 space-y-2">
          {scripted.map((a) => (
            <div key={a.id} className="rounded-xl border border-live/40 bg-surface p-4">
              <p className="font-bold text-ink">{a.title}</p>
              <Markdown text={bodyFor(a.body, reader)} />
              {articles.some((x) => x.id === a.article) ? (
                <button type="button" onClick={() => open(articles.find((x) => x.id === a.article)!)} className="min-h-11 font-semibold text-live underline">
                  Show the full steps
                </button>
              ) : null}
            </div>
          ))}
          {found.map((d) => (
            <button key={d.id} type="button" onClick={() => open(d)} className={row}>
              {d.title}
            </button>
          ))}
          {nothing ? (
            <div role="status" className="text-ink-2">
              <p className="font-semibold text-ink">We have no answer for that yet.</p>
              <p>Try other words, such as printer, refund or PIN.{send ? ' Press Search and we will note the question, without names or numbers.' : ''}</p>
              <Contact links={links} />
            </div>
          ) : gaveUp === asked ? (
            <div role="status" className="text-ink-2">
              <p>Sorry about that.</p>
              <Contact links={links} />
            </div>
          ) : (
            <button type="button" onClick={giveUp} className="min-h-11 text-sm text-ink-2 underline">
              None of these answers it
            </button>
          )}
        </div>
      ) : (
        <div className="mt-4">
          {own ? (
            <button type="button" onClick={() => open(own)} className={`${row} mb-4`}>
              Help for this page: {own.title}
            </button>
          ) : null}
          <h2 className="text-base font-bold text-ink">How do I…</h2>
          <ul className="mt-2 space-y-2">
            {guides.map((d) => (
              <li key={d.id}>
                <button type="button" onClick={() => open(d)} className={`${row} justify-between gap-3`}>
                  {d.title}
                  <Icon name="chevron-right" className="h-5 w-5 shrink-0 text-live" />
                </button>
              </li>
            ))}
          </ul>
          <Questions title="New to this? Start here" docs={answers.filter((a) => a.topic === 'start')} open={open} />
          <Questions title="Common questions" docs={answers.filter((a) => a.topic !== 'start')} open={open} />
          <details className="mt-5">
            <summary className="min-h-11 cursor-pointer text-base font-bold text-ink">Every help page</summary>
            <ul className="mt-2 space-y-2">
              {articles.filter((d) => !d.guide).map((d) => (
                <li key={d.id}>
                  <button type="button" onClick={() => open(d)} className={row}>
                    {d.title}
                  </button>
                </li>
              ))}
            </ul>
          </details>
          <Contact links={links} />
        </div>
      )}
    </div>
  );
}
