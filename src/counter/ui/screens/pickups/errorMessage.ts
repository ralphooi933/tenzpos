import {
  NoOpenShiftError,
  PinError,
  ValidationError,
} from "../../../services/errors";
import { STALE_PREORDER } from "../../../services/preorders";
import { approverPinErrorMessage } from "../../components/OwnerPinDialog";

export function errorMessage(e: unknown): string {
  if (e instanceof PinError) return approverPinErrorMessage(e);
  if (e instanceof NoOpenShiftError) return "Open a shift first";
  if (e instanceof ValidationError) {
    return e.message === STALE_PREORDER
      ? "This order was changed elsewhere — refresh"
      : e.message;
  }
  return "Something went wrong — please try again";
}
