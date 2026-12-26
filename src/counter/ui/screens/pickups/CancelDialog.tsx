import { useId, useRef, useState } from "react";
import { Button, errorBoxClass, inputClass } from "../../../../ui";
import type { Preorder, Staff } from "../../../db/schema";
import {
  cancelPreorder,
  cancelUnpaidPreorder,
} from "../../../services/preorders";
import { Dialog } from "../../components/Dialog";
import { OwnerPinDialog } from "../../components/OwnerPinDialog";
import { useDeps } from "../../DepsContext";
import { errorMessage } from "./errorMessage";

/** An unpaid order is cancelled with an optional reason and no PIN (no money was taken); a paid one is refunded with the owner PIN. */
export function CancelDialog({
  preorder,
  staff,
  onDone,
  onClose,
}: {
  preorder: Preorder;
  staff: Staff;
  onDone: () => void;
  onClose: () => void;
}) {
  const uid = useId();
  const deps = useDeps();
  // One request id per dialog open, so a retried confirm cannot refund twice.
  const [requestId] = useState(() => deps.newId());
  const [reason, setReason] = useState("");
  const [pinOpen, setPinOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const unpaid = preorder.saleId === null;

  async function submit(pin: string | null) {
    if (busyRef.current) return;
    busyRef.current = true;
    setPinOpen(false);
    setBusy(true);
    setError(null);
    try {
      if (pin === null)
        await cancelUnpaidPreorder(deps, {
          preorderId: preorder.id,
          staffId: staff.id,
          reason,
        });
      else
        await cancelPreorder(deps, {
          requestId,
          staffId: staff.id,
          ownerPin: pin,
          preorderId: preorder.id,
          reason,
        });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog
        title="Cancel pre-order"
        onClose={pinOpen || busy ? undefined : onClose}
      >
        <p className="mb-3 text-lg text-ink">
          {unpaid ? (
            <>
              Cancel the unpaid order for <b>{preorder.customerName}</b>. No
              money was taken, so there is nothing to refund.
            </>
          ) : (
            <>
              Cancel the order for <b>{preorder.customerName}</b> and refund it
              in full. This needs the owner PIN.
            </>
          )}
        </p>
        <label
          htmlFor={`${uid}-reason`}
          className="mb-4 block text-lg font-semibold"
        >
          {unpaid ? "Reason (optional)" : "Reason"}
          <input
            id={`${uid}-reason`}
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={`${inputClass} mt-1 w-full text-lg font-normal`}
          />
        </label>
        <p
          role="alert"
          className={`mb-3 min-h-6 text-lg font-medium ${error ? errorBoxClass : ""}`}
        >
          {error}
        </p>
        {unpaid ? (
          <Button
            variant="danger"
            size="lg"
            disabled={busy}
            onClick={() => void submit(null)}
            className="w-full text-xl font-bold"
          >
            Cancel order
          </Button>
        ) : (
          <Button
            variant="danger"
            size="lg"
            disabled={reason.trim() === "" || busy}
            onClick={() => setPinOpen(true)}
            className="w-full text-xl font-bold"
          >
            Continue
          </Button>
        )}
      </Dialog>
      {pinOpen && (
        <OwnerPinDialog
          title="Manager PIN required"
          onEntered={(pin) => void submit(pin)}
          onCancel={() => setPinOpen(false)}
        />
      )}
    </>
  );
}
