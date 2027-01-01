import { type Sen } from '../../../../domain';
import { Button } from '../../../../ui';
import { Money } from '../../components/Money';
import { NumberPad } from '../../components/NumberPad';
// EVENT:
import { eventFeaturesEnabled } from '../../../../shared/eventFlag';

const QUICK: { label: string; sen: Sen }[] = [
  { label: 'RM10', sen: 1000 },
  { label: 'RM20', sen: 2000 },
  { label: 'RM50', sen: 5000 },
  { label: 'RM100', sen: 10000 },
];

/** Cash received and the change to give back. */
export function CashPanel({
  due,
  change,
  tendered,
  onTendered,
  pending,
}: {
  due: Sen;
  /** null until enough has been received. */
  change: Sen | null;
  tendered: Sen;
  onTendered: (sen: Sen) => void;
  pending: boolean;
}) {
  // EVENT: the cash notes are big buttons.
  const big = eventFeaturesEnabled();
  const noteClass = big ? 'min-h-16 min-w-0 rounded-2xl px-1 text-xl font-bold' : 'rounded-full text-base font-semibold';
  return (
    <div className="flex w-[30rem] min-w-0 max-w-[58%] shrink-0 flex-col gap-3 max-sm:w-full max-sm:max-w-full">
      <p data-testid="change" className="rounded-2xl bg-success/15 p-4 text-3xl font-bold text-success ring-1 ring-success/40">
        Change {change === null ? '—' : <Money sen={change} />}
      </p>
      <div className={big ? 'flex flex-col gap-2' : 'flex items-center justify-between gap-2'}>
        <p className="whitespace-nowrap text-base font-semibold text-ink-2">Cash received</p>
        <div className={big ? 'grid grid-cols-5 gap-2' : 'flex flex-wrap justify-end gap-1.5'}>
          <Button disabled={pending} onClick={() => onTendered(due)} className={noteClass}>
            Exact
          </Button>
          {QUICK.map((q) => (
            <Button key={q.label} disabled={pending || q.sen < due} onClick={() => onTendered(q.sen)} className={noteClass}>
              {q.label}
            </Button>
          ))}
        </div>
      </div>
      <div className="[&>[data-testid=number-pad]]:w-full">
        <NumberPad value={tendered} onChange={onTendered} disabled={pending} />
      </div>
    </div>
  );
}
