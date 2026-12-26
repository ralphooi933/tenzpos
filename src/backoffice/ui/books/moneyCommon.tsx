import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import { isNative } from '../../../counter/native/platform';
import { printSystemPage } from '../../../counter/native/systemPrint';
import { printInBrowser } from '../../../counter/native/webPrint';
import { closedShifts, drawerCash, moneyOverview, type FromDrawer, type MoneyOverview, type TillItem } from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob } from '../download';
import { useShop } from '../ShopContext';
import { inputClass } from '../components/Field';
import { messageOf } from '../errors';
import { formatDateDMY } from '../../../domain';
import { money } from './common';
import { drawerChoice } from './drawerChoice';

/** One id per thing being saved: the same on a second press or a retry, a new one when anything typed changes or it is done. */
export function useRequestId(values: unknown): [string, () => void] {
  const deps = useBoDeps();
  const [round, setRound] = useState(0);
  const key = JSON.stringify(values);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const id = useMemo(() => deps.newId(), [key, round]);
  return [id, useCallback(() => setRound((n) => n + 1), [])];
}

/** Runs one change at a time and keeps what went wrong. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = useCallback(async (work: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const said = await work();
      if (said) setNote(said);
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, note, run, setError };
}

const ITEM_NAMES: Record<TillItem['kind'], [out: string, into: string]> = {
  cash: ['Cash taken out at the till', 'Cash put in at the till'],
  count: ['The till counted short', 'The till counted over'],
  gap: ['The drawer had less when a shift opened', 'The drawer had more when a shift opened'],
};
export const itemName = (i: { kind: TillItem['kind']; sen: number }) => ITEM_NAMES[i.kind][i.sen < 0 ? 0 : 1];
export const itemText = (i: TillItem) => `${itemName(i)}, ${money(i.openSen)} on ${formatDateDMY(i.day)}${i.reason ? `: ${i.reason}` : ''}`;

/**
 * Money through the drawer: an optional "which till record was it?", and where the books cannot know it, one question: was the
 * money moved before the last count (or counts, one per outlet), or after one of them? Nothing is pre-selected for the question and the form must not save while
 * `missing` says so. What drawerChoice finds is chosen already; choosing from the list also answers the question.
 * `apart`: the choice that the money never went into the drawer. `tillOnly`: no closing can be named here.
 */
export function useDrawer(active: boolean, dir: 'out' | 'in', sen: number | null, date: string, apart?: string, tillOnly?: boolean) {
  const deps = useBoDeps();
  // What the person chose, on the list or by answering, and the question that was on screen then (its closings and direction).
  const [picked, setPicked] = useState<{ value: string; ids: string[]; dir: 'out' | 'in'; answered: boolean } | null>(null);
  const [round, setRound] = useState(0);
  const till = useLoad(async () => {
    if (!active) return null;
    const [drawer, shifts] = await Promise.all([drawerCash(deps), closedShifts(deps)]);
    return { drawer, shifts };
  }, `${active}-${round}`);
  const data = active ? till.data : null;
  const closings = tillOnly ? [] : (data?.shifts ?? []);
  const { items, found, counted, ask } = drawerChoice(data?.drawer.items ?? [], closings, dir, sen, date);
  const shifts = closings.filter((s) => dir === 'in' || s.leftSen >= (sen ?? 0));
  const offered = (v: string) =>
    (v === 'apart' && !!apart) || items.some((i) => `i:${i.kind}:${i.id}` === v) || shifts.some((s) => `after:${s.id}` === v);
  // "Before" (or "not recorded at the till") holds while it was said about every count now asked about; "after" one of them
  // while that one is still asked about and fits; a record or closing from the list while it is listed.
  const fits = (p: NonNullable<typeof picked>) =>
    p.value === 'none' ? ask.every((a) => p.ids.includes(a.id)) && (ask.length === 0 || p.dir === dir)
      : offered(p.value) && (!p.answered || (p.dir === dir && ask.some((a) => `after:${a.id}` === p.value)));
  const value = picked && fits(picked) ? picked.value : '';
  const chosen = value || (found ? `i:${found.kind}:${found.id}` : '');
  const item = items.find((i) => `i:${i.kind}:${i.id}` === chosen);
  const after = shifts.find((s) => `after:${s.id}` === chosen);
  const from: FromDrawer = !active ? {} : item ? { link: { kind: item.kind, id: item.id } } : after ? { afterShiftId: after.id } : {};
  const hasTill = !!data && data.drawer.hasTill;
  const several = ask.length > 1;
  const before = several ? 'Before the counts' : 'Before the count';
  const full = dir === 'out' ? ask.filter((a) => a.leftSen < (sen ?? 0)) : [];
  const missing = !active ? null
    : !data ? (till.error ? 'The till records could not be loaded. Try again before saving.' : 'Checking the till records...')
      : ask.length && !value ? `To save, first choose "${before}" or ${several ? 'one of the "After the count" choices' : '"After the count"'}.` : null;
  const answer = !value ? null : ask.some((a) => value === `after:${a.id}`) ? value : value === 'none' || item ? 'before' : null;
  const dated = ask.map((a) => `${formatDateDMY(a.day)}${a.outlet ? ` (${several ? '' : 'at '}${a.outlet})` : ''}`);
  const way = dir === 'out' ? 'taken out' : 'put in';
  const question = several
    ? `The drawers were last counted on ${dated.slice(0, -1).join(', ')} and ${dated.at(-1)}. Was this money ${way} before those counts, or after one of them?`
    : `The drawer was last counted on ${dated[0]}. Was this money ${way} before or after that count?`;
  const pick = (v: string, answered: boolean) => setPicked({ value: v, ids: ask.map((a) => a.id), dir, answered });
  return {
    from,
    /** What still has to be said before this may be saved, in words; null when nothing. */
    missing,
    keptApart: active && !!apart && chosen === 'apart',
    /** The person picked a closing from the list: it is that day, not the one typed. */
    day: value && !picked!.answered ? after?.day : undefined,
    reset: () => { setPicked(null); setRound((n) => n + 1); },
    field: data && (hasTill || apart) ? (
      <div className="flex flex-col gap-2">
        {ask.length ? (
          <Choice<string>
            label={question}
            options={[['before', before], ...ask.map((a): [string, string] => [`after:${a.id}`, several ? `After the count at ${a.outlet}` : 'After the count'])]}
            value={answer}
            disabled={full.map((a) => `after:${a.id}`)}
            why={full.map((a) => `Only ${money(a.leftSen)} was left after ${several ? `the count at ${a.outlet}` : 'that count'}.`).join(' ') || undefined}
            onChange={(v) => {
              if (v === 'before' && item) return;
              pick(v === 'before' ? 'none' : v, true);
            }}
          />
        ) : null}
        <label className="flex flex-col gap-1">
          <span className="text-sm font-semibold">{hasTill ? 'Which till record was it? (optional)' : 'Where is the cash?'}</span>
          <select className={`${inputClass} min-h-11`} value={chosen} onChange={(e) => pick(e.target.value || 'none', false)}>
            <option value="">{ask.length && !value ? 'None chosen' : hasTill ? 'Not recorded at the till' : 'In the drawer'}</option>
            {hasTill ? items.map((i) => <option key={`${i.kind}-${i.id}`} value={`i:${i.kind}:${i.id}`}>{itemText(i)}</option>) : null}
            {shifts.map((s) => (
              <option key={s.id} value={`after:${s.id}`}>After closing on {formatDateDMY(s.day)}{s.outlet ? ` at ${s.outlet}` : ''} (counted {money(s.countedSen)})</option>
            ))}
            {apart ? <option value="apart">{apart}</option> : null}
          </select>
        </label>
        {!value && counted ? (
          <p className="text-sm text-ink-2">
            Chosen for you: the till counted {dir === 'out' ? 'short' : 'over'} by the same amount on {formatDateDMY(counted.day)}{counted.outlet ? ` at ${counted.outlet}` : ''}.
          </p>
        ) : null}
      </div>
    ) : till.error ? (
      <div>
        <p role="alert" className={errorBoxClass}>{till.error}</p>
        <Button onClick={() => void till.reload()}>Try again</Button>
      </div>
    ) : null,
  };
}

export function Messages({ error, note }: { error: string | null; note?: string | null }) {
  return (
    <>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
    </>
  );
}

/** Loads something, and again when asked. */
export function useLoad<T>(load: () => Promise<T>, key: string): { data: T | null; error: string | null; reload(): Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
}

/** The frame of every bank and cash screen, with where the money is and whether it may be changed. */
export function MoneyPage({
  title, intro, children, eventCosts = false,
}: {
  /** The one screen that also works for an Event shop without the add-on. */
  eventCosts?: boolean;
  title: string;
  intro: string;
  children(x: { overview: MoneyOverview; canWrite: boolean; reload(): Promise<void> }): ReactNode;
}) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const { data, error, reload } = useLoad(() => moneyOverview(deps), 'overview');
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">{title}</h1>
      <p className="mt-1 text-sm text-ink-2">{intro}</p>
      {error ? <p role="alert" className={`mt-3 ${errorBoxClass}`}>{error}</p> : null}
      {!data && !error ? <p className="mt-3 text-ink-2">Loading...</p> : null}
      {data && !data.available && !(eventCosts && data.eventCostsOnly) ? (
        <p className="mt-3">Bookkeeping is an add-on on our hosted service. What was recorded before can still be read.</p>
      ) : null}
      {/* A free Event shop has nothing recorded on the other screens. */}
      {data && !(data.eventCostsOnly && !eventCosts && !data.setUp) ? <div className="mt-3 flex flex-col gap-4">{children({ overview: data, canWrite: !readOnly && (data.available || (eventCosts && !!data.eventCostsOnly)), reload })}</div> : null}
    </section>
  );
}

/** A choice of a few, as large buttons. */
export function Choice<T extends string>({
  label, options, value, onChange, disabled, why,
}: {
  label: string;
  options: ReadonlyArray<readonly [NoInfer<T>, string]>;
  value: T | null;
  onChange(v: NoInfer<T>): void;
  /** Choices that cannot be made now, and why. */
  disabled?: ReadonlyArray<NoInfer<T>>;
  why?: string;
}) {
  const whyId = useId();
  return (
    <fieldset aria-describedby={why ? whyId : undefined}>
      <legend className="text-sm font-medium text-ink-2">{label}</legend>
      <div className="mt-1 flex flex-wrap gap-2">
        {options.map(([v, text]) => (
          <Button key={v} variant={value === v ? 'primary' : 'secondary'} aria-pressed={value === v} disabled={disabled?.includes(v)} onClick={() => onChange(v)}>
            {text}
          </Button>
        ))}
      </div>
      {why ? <p id={whyId} className="mt-1 text-sm text-ink-2">{why}</p> : null}
    </fieldset>
  );
}

export const printPage = (title: string, body: string): Promise<void> => {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(title)}</title><style>
.slip{font:13px/1.4 system-ui,sans-serif;color:#111}.slip table{width:100%;border-collapse:collapse}.slip th,.slip td{text-align:left;padding:4px;border-bottom:1px solid #ddd}.slip .r{text-align:right}
</style></head><body><div class="slip">${body}</div></body></html>`;
  const job = { html, name: `${title.replace(/[^\p{L}\p{N}]+/gu, '-')}.pdf`, paper: 'a4' as const };
  return isNative() ? printSystemPage(job) : printInBrowser(job);
};

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A download in a browser; saved in Downloads by the app. */
export async function saveCsv(name: string, csv: string): Promise<void> {
  await downloadBlob(name, new Blob([csv], { type: 'text/csv;charset=utf-8' }));
}
