import { formatDateDMY, formatRM } from "../../../../domain";
import type { Preorder } from "../../../db/schema";
import { pickupDate, timeText } from "../../pickupFormat";

/** Later days' orders, grouped by date; tapping a date opens that day. */
export function UpcomingList({
  orders,
  onDay,
}: {
  orders: Preorder[];
  onDay: (date: string) => void;
}) {
  return (
    <section aria-label="Upcoming" className="mt-8">
      <h2 className="mb-2 text-xl font-bold text-ink-2">Upcoming</h2>
      {[
        ...new Set(orders.map((p) => pickupDate(p.pickupAt))),
      ].map((date) => (
        <div key={date} className="mb-3">
          <button
            type="button"
            onClick={() => onDay(date)}
            className="mb-1 min-h-12 rounded-lg px-2 text-lg font-semibold text-ink underline hover:bg-surface"
          >
            {formatDateDMY(date)}
          </button>
          <ul className="space-y-1">
            {orders
              .filter((p) => pickupDate(p.pickupAt) === date)
              .map((p) => (
                <li
                  key={p.id}
                  className="flex flex-wrap gap-x-3 text-base text-ink-2"
                >
                  <span className="font-bold tabular-nums">
                    {timeText(p.pickupAt)}
                  </span>
                  <span className="font-semibold">
                    {p.customerName}
                  </span>
                  <span>
                    {p.lines
                      .map((l) => `${l.qty} × ${l.variantName}`)
                      .join(", ")}
                  </span>
                  <span
                    className={
                      p.saleId === null
                        ? "font-semibold text-warn"
                        : "text-success"
                    }
                  >
                    {p.saleId === null
                      ? `Not paid ${formatRM(p.dueSen ?? 0)}`
                      : "Paid"}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
