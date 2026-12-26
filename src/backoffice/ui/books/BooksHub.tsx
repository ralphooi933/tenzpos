import { areaOf } from './areas';

/** An area of Bookkeeping: what each of its screens is for, as large things to press. */
export function BooksHub({ path }: { path: string }) {
  const area = areaOf(path)!;
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">{area.label}</h1>
      <p className="mt-1 text-sm text-ink-2">{area.about}</p>
      <ul className="mt-3 grid max-w-3xl gap-3 sm:grid-cols-2">
        {area.screens.map((s) => (
          <li key={s.path}>
            <a href={`#${s.path}`} className="block h-full rounded-2xl border border-line bg-surface p-4 hover:bg-raised">
              <span className="block text-lg font-bold">{s.label}</span>
              <span className="block text-sm text-ink-2">{s.about}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
