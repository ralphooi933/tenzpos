import { formatDateDMY } from "../../../../domain";
import { DateField } from "../../../../shared/DateField";

/** Today, the next working day, or any date. */
export function DayPicker({
  today,
  next,
  day,
  dateText,
  onDay,
  onType,
}: {
  /** undefined while loading, like `next`. */
  today: string | undefined;
  next: string | undefined;
  /** The day whose orders are listed. */
  day: string | null;
  dateText: string;
  onDay: (date: string) => void;
  onType: (text: string) => void;
}) {
  const dayButton = (label: string, date: string | undefined) => (
    <button
      type="button"
      aria-pressed={date !== undefined && day === date}
      disabled={date === undefined}
      onClick={() => {
        if (date) onDay(date);
      }}
      className={`min-h-12 rounded-xl px-4 text-lg font-semibold active:translate-y-px disabled:opacity-40 ${
        date !== undefined && day === date
          ? "bg-raised text-ink ring-1 ring-line"
          : "text-ink-2 hover:bg-surface"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="mb-4 flex flex-wrap items-center gap-1 self-start rounded-2xl bg-sunk p-1 w-fit">
      {dayButton("Today", today)}
      {dayButton(
        `Next working day${next !== undefined && next !== today ? ` (${formatDateDMY(next)})` : ""}`,
        next,
      )}
      <label className="flex items-center gap-2 pl-2 text-lg font-semibold text-ink-2">
        Pickup day
        <DateField
          value={dateText}
          onChange={onType}
          className="relative flex min-h-12 items-center rounded-xl border border-line bg-surface px-3 text-lg font-normal text-ink"
        />
      </label>
    </div>
  );
}
