import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../../../ui';
import type { BooksStatus } from '../../services/books';
import { loadBooksHome, type BooksHome } from '../../services/booksHome';
import { useBoDeps } from '../BoDepsContext';
import { money } from './common';
import { InOutChart } from './InOutChart';

const MONEY: Array<[keyof NonNullable<BooksStatus['money']>, string]> = [
  ['cashSen', 'Cash in the shop'],
  ['bankSen', 'Bank'],
  ['notBankedSen', 'Card and e-wallet money not yet in the bank'],
  ['stockSen', 'Stock'],
  ['owedToYouSen', 'Customers owe you'],
  ['youOweSen', 'You owe suppliers'],
  ['sstSen', 'SST to pay'],
  ['customerMoneySen', 'Held for customers (deposits and store credit)'],
  ['toCheckSen', 'Amounts to check'],
  ['unexplainedSen', 'Drawer money not explained yet'],
];
const ALWAYS = ['cashSen', 'bankSen', 'stockSen'];

const Box = ({ title, link, children, className = '' }: { title: string; link?: [string, string]; children: ReactNode; className?: string }) => (
  <section aria-label={title} className={`border border-line bg-surface p-5 ${className}`}>
    <div className="mb-4 flex items-baseline justify-between gap-3">
      <h2 className="text-lg font-bold">{title}</h2>
      {link ? <a href={`#${link[0]}`} className="shrink-0 text-sm font-semibold text-link underline-offset-4 hover:underline">{link[1]}</a> : null}
    </div>
    {children}
  </section>
);

function Figure({ label, sen, note, path, bad }: { label: string; sen: number | null; note: ReactNode; path: string; bad?: boolean }) {
  return (
    <a href={`#${path}`} className="flex min-w-0 flex-col bg-surface p-4 transition-colors hover:bg-sunk sm:p-5">
      <span className="text-sm font-medium text-ink-2">{label}</span>
      <span className={`mt-1 text-xl sm:text-[26px] font-bold leading-tight tracking-tight tabular-nums ${bad ? 'text-danger' : ''}`}>{sen === null ? '-' : money(sen)}</span>
      <span className="mt-1 text-sm text-ink-3">{note}</span>
    </a>
  );
}

/** How the business is doing at a glance, and what needs doing. Every figure opens the page it comes from. */
export function BooksDashboard({ status }: { status: BooksStatus }) {
  const deps = useBoDeps();
  const [home, setHome] = useState<BooksHome | null>(null);
  useEffect(() => {
    let live = true;
    void loadBooksHome(deps, status, money).then((h) => live && setHome(h));
    return () => {
      live = false;
    };
  }, [deps, status]);
  const m = status.money;
  const now = home?.thisMonth ?? null;
  const spent = (now?.rows ?? []).filter((r) => r.type !== 'income' && r.sen > 0).sort((a, b) => b.sen - a.sen);
  const top = spent.slice(0, 5);
  const rest = spent.slice(5).reduce((a, r) => a + r.sen, 0);
  const bars = rest > 0 ? [...top, { id: 'rest', name: 'Everything else', sen: rest }] : top;
  const most = Math.max(1, ...bars.map((r) => r.sen));
  const late = home?.todo.find((t) => t.key === 'late');

  return (
    <>
      {/* One block, its figures divided by hairlines: the gap shows the line colour behind. */}
      <div role="region" aria-label="Key figures" className="grid grid-cols-2 gap-px border border-line bg-line xl:grid-cols-4">
        <Figure
          label={now && now.profitSen < 0 ? 'Loss this month so far' : 'Profit this month so far'}
          sen={now ? Math.abs(now.profitSen) : null}
          bad={!!now && now.profitSen < 0}
          note={home && !now ? 'Could not be worked out' : now ? `Earned ${money(now.incomeSen)}, spent ${money(now.costSen + now.expenseSen)}` : 'Working it out'}
          path="/books/profit"
        />
        <Figure label="Cash in the shop" sen={m?.cashSen ?? 0} note="What should be in the drawers" path="/books/cashbook" bad={(m?.cashSen ?? 0) < 0} />
        <Figure label="Bank" sen={m?.bankSen ?? 0} note={m?.notBankedSen ? `${money(m.notBankedSen)} still on its way` : 'According to your records'} path="/books/money" bad={(m?.bankSen ?? 0) < 0} />
        <Figure label="You owe suppliers" sen={m?.youOweSen ?? 0} note={late ? `${late.detail} is late` : 'Nothing is late'} path="/books/pay" />
      </div>

      <div className="grid gap-4 xl:grid-cols-[5fr_3fr]">
        <Box title="Earned and spent" link={['/books/profit', 'Full report']}>
          {!home ? <p role="status" className="text-ink-2">Working it out...</p>
            : home.months.some((x) => x.inSen || x.outSen) ? <InOutChart months={home.months} />
            : <p className="text-ink-2">Nothing yet. Your sales and costs show here as soon as there are some.</p>}
        </Box>
        <Box title="To do">
          {!home ? <p role="status" className="text-ink-2">Looking...</p> : home.todo.length === 0 ? (
            <p className="flex items-center gap-3 font-medium text-success"><Icon name="check" className="h-5 w-5" />Nothing to do. Your books are up to date.</p>
          ) : (
            <ul className="-mx-5 -mb-5 divide-y divide-line-soft border-t border-line-soft">
              {home.todo.map((t) => (
                <li key={t.key}>
                  <a href={`#${t.path}`} className={`flex min-h-14 items-center gap-3 border-l-4 px-4 py-2.5 transition-colors hover:bg-sunk ${t.urgent ? 'border-l-danger-strong' : 'border-l-transparent'}`}>
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{t.text}</span>
                      {t.detail ? <span className="block text-sm text-ink-2">{t.detail}</span> : null}
                    </span>
                    <Icon name="chevron-right" className="h-4 w-4 shrink-0 text-ink-3" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Box>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Box title="What you spent on this month" link={['/books/expenses', 'All expenses']}>
          {!home ? <p className="text-ink-2">Working it out...</p> : bars.length === 0 ? <p className="text-ink-2">No costs recorded this month.</p> : (
            <ul className="space-y-3">
              {bars.map((r) => (
                <li key={r.id}>
                  <div className="flex justify-between gap-3 text-[15px]"><span>{r.name}</span><span className="shrink-0 font-semibold tabular-nums">{money(r.sen)}</span></div>
                  <div aria-hidden="true" className="mt-1 h-2 bg-raised"><div className="h-2" style={{ width: `${Math.max(1, (r.sen / most) * 100)}%`, background: '#d97706' }} /></div>
                </li>
              ))}
            </ul>
          )}
        </Box>
        {m ? (
          <Box title="Where your money is" link={['/books/profit', 'Full balance']}>
            <dl className="divide-y divide-line-soft">
              {MONEY.filter(([k]) => m[k] !== 0 || ALWAYS.includes(k)).map(([k, label]) => (
                <div key={k} className="flex justify-between gap-4 py-2 first:pt-0 last:pb-0">
                  <dt className="text-[15px] text-ink-2">{label}</dt>
                  <dd className="shrink-0 font-semibold tabular-nums">{money(m[k])}</dd>
                </div>
              ))}
            </dl>
          </Box>
        ) : null}
      </div>
      {home?.partly ? <p className="text-sm text-ink-3">Some figures could not be read, so this page may be missing something. Open it again in a moment.</p> : null}
    </>
  );
}
