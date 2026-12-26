import { formatRM } from "../../../../domain";
import { Badge, Button } from "../../../../ui";
import type { Preorder } from "../../../db/schema";
import { timeText, whenText } from "../../pickupFormat";

export function PreorderCard({
  p,
  overdue,
  busy,
  onMove,
  onCollectPay,
  onCancel,
}: {
  p: Preorder;
  overdue: boolean;
  busy: boolean;
  onMove: (p: Preorder, to: "ready" | "collected") => void;
  onCollectPay: (p: Preorder) => void;
  onCancel: (p: Preorder) => void;
}) {
  const btn = "text-lg font-semibold";
  const unpaid = p.saleId === null;
  const edge = overdue
    ? "border-danger/60 bg-danger/10"
    : unpaid
      ? "border-preorder bg-surface"
      : p.status === "ready"
        ? "border-success bg-surface"
        : "border-line bg-surface";
  return (
    <li
      aria-label={`Pre-order for ${p.customerName}`}
      className={`flex flex-wrap items-center gap-4 rounded-2xl border border-l-8 p-4 ${edge}`}
    >
      <div className="text-3xl font-bold tabular-nums text-ink">
        {overdue ? whenText(p.pickupAt) : timeText(p.pickupAt)}
      </div>
      <div className="min-w-64 flex-1">
        <div className="text-xl font-bold text-ink">
          <span>{p.customerName}</span>
          {p.phone && (
            <span className="ml-3 text-base font-normal text-ink-2">
              {p.phone}
            </span>
          )}
        </div>
        <div className="text-ink-2">
          {p.lines.map((l) => `${l.qty} × ${l.variantName}`).join(", ")}
        </div>
        {p.notes && <div className="italic text-ink-3">{p.notes}</div>}
        {overdue && (
          <p className="mt-1 text-lg font-semibold text-danger">
            Not collected — follow up with customer
          </p>
        )}
      </div>
      <span data-testid="payment">
        {unpaid ? (
          <Badge tone="warn">{`Not paid ${formatRM(p.dueSen ?? 0)}`}</Badge>
        ) : (
          <Badge tone="success">Paid</Badge>
        )}
      </span>
      {p.status === "ready" && (
        <span data-testid="status">
          <Badge tone="success">Ready</Badge>
        </span>
      )}
      <div className="ml-auto flex gap-2">
        {p.status === "open" && (
          <Button
            disabled={busy}
            onClick={() => onMove(p, "ready")}
            className={btn}
          >
            Item ready
          </Button>
        )}
        {unpaid ? (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => onCollectPay(p)}
            className={btn}
          >
            Collect & pay
          </Button>
        ) : (
          <Button
            disabled={busy}
            onClick={() => onMove(p, "collected")}
            className={btn}
          >
            Item collected
          </Button>
        )}
        <Button disabled={busy} onClick={() => onCancel(p)} className={btn}>
          Cancel
        </Button>
      </div>
    </li>
  );
}
