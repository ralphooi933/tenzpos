import { Icon } from '../../../ui';
import { areaOf, type Tone } from './areas';

const TONE: Record<Tone, string> = {
  teal: 'bg-[#dff3f4] text-[#00606d]',
  blue: 'bg-[#e1ecfc] text-[#1a56b8]',
  purple: 'bg-[#ebe4fb] text-[#5b25bd]',
  amber: 'bg-[#fdedd3] text-[#8a4b00]',
  green: 'bg-[#dcf3e6] text-[#0a603c]',
  red: 'bg-[#fbe3e1] text-[#a8201a]',
};
const COLUMNS: Record<number, string> = { 1: 'max-w-xl', 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-2 xl:grid-cols-3' };

/** An area of Bookkeeping: what each of its screens is for. Each group is one block, divided by hairlines. */
export function BooksHub({ path }: { path: string }) {
  const area = areaOf(path)!;
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">{area.label}</h1>
      <p className="mt-1 max-w-2xl text-base text-ink-2">{area.about}</p>
      {area.groups.map((g) => (
        <div key={g.title ?? area.path} className="mt-6 max-w-6xl">
          {g.title ? <h2 className="mb-2 text-lg font-bold">{g.title}</h2> : null}
          <ul className={`grid gap-px border border-line bg-line ${COLUMNS[g.screens.length === 4 ? 2 : Math.min(3, g.screens.length)]}`}>
            {g.screens.map((s, i) => (
              // An odd last one on two columns takes the whole row, so the block has no empty corner.
              <li key={s.path} className={`bg-surface ${g.screens.length === 3 && i === 2 ? 'sm:max-xl:col-span-2' : ''}`}>
                <a href={`#${s.path}`} className="group flex h-full items-start gap-4 p-5 transition-colors hover:bg-sunk">
                  <span aria-hidden="true" className={`grid h-11 w-11 shrink-0 place-items-center ${TONE[s.tone]}`}>
                    <Icon name={s.icon} className="h-6 w-6" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[17px] font-bold">{s.label}</span>
                    <span className="mt-0.5 block text-[15px] text-ink-2">{s.about}</span>
                    {s.when ? <span className="mt-2 block text-[15px] text-ink"><b>Use it when: </b>{s.when}</span> : null}
                  </span>
                  <Icon name="chevron-right" className="mt-3 h-4 w-4 shrink-0 text-ink-3 transition-transform group-hover:translate-x-1 group-hover:text-ink" />
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
