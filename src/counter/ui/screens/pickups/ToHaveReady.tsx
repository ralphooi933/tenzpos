import type { pickupDay } from "../../../services/preorders";

/** How many of each item the day's orders need. */
export function ToHaveReady({
  totals,
}: {
  totals: Awaited<ReturnType<typeof pickupDay>>["skuTotals"];
}) {
  return (
    <aside className="sticky top-6 self-start rounded-3xl border border-line bg-surface p-5 text-ink lg:w-[330px] lg:shrink-0">
      <table
        aria-label="To have ready"
        className="w-full text-left text-lg"
      >
        <thead>
          <tr className="border-b border-line text-ink-3">
            <th className="py-1 pr-4">To have ready</th>
            <th className="py-1 text-right">Qty</th>
          </tr>
        </thead>
        <tbody>
          {totals.map((t) => (
            <tr key={t.variantId} className="border-b border-line-soft">
              <td className="py-2 pr-4">{t.variantName}</td>
              <td className="py-2 text-right text-3xl font-bold tabular-nums text-preorder-ink">
                {t.qty}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </aside>
  );
}
