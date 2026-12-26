import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { legacyKindOf, openLines, priceCart, type CartInput, type LineQty, type PaymentType, type PricingContext, type Sen } from '../../../../domain';
import { heldDeposits } from '../../../services/reservations';
import { useDeps } from '../../DepsContext';

/**
 * Held deposits of seated parties. The one of this order's table is taken off unless the cashier says otherwise.
 * Also in Event: a party can still hold a deposit taken before the switch.
 */
export function useHeldDeposit({
  applies,
  cart,
  ctx,
  types,
  tableOrder,
}: {
  /** A pre-order or a collection takes no deposit. */
  applies: boolean;
  cart: CartInput;
  ctx: PricingContext;
  /** Every payment type, for the kind of the way a deposit was paid. */
  types: PaymentType[];
  tableOrder: { id: string; picks: LineQty[] } | undefined;
}) {
  const deps = useDeps();
  const allHeld = useLiveQuery(() => (applies ? heldDeposits(deps) : Promise.resolve([])), [deps, applies]) ?? [];
  const orderTable = useLiveQuery(async () => (tableOrder ? (await deps.db.openOrders.get(tableOrder.id))?.tableId : undefined), [deps, tableOrder?.id]);
  // Only this table's party, and parties seated without a table (which the cashier picks by hand).
  const deposits = allHeld.filter((d) => d.reservation.tableId === null || d.reservation.tableId === orderTable);
  // A split payment uses a deposit only when it is at least the deposit, or pays everything left on the order.
  const restOfOrder = useLiveQuery(async () => {
    if (!tableOrder) return true;
    const o = await deps.db.openOrders.get(tableOrder.id);
    const units = tableOrder.picks.reduce((a, p) => a + p.qty, 0);
    return !!o && units === openLines(o).reduce((a, l) => a + l.qty, 0);
  }, [deps, tableOrder]) ?? false;
  const [choice, choose] = useState<string | null | undefined>(undefined);
  const depositId = choice === undefined
    ? (deposits.find((d) => orderTable !== undefined && d.reservation.tableId === orderTable)?.deposit.id ?? null)
    : choice;
  const chosen = deposits.find((d) => d.deposit.id === depositId) ?? null;

  /** This payment is a part of the order worth less than the deposit. */
  const tooSmall = (sen: Sen): boolean => !restOfOrder && priceCart(cart, ctx).totalSen < sen;
  const held = chosen && !tooSmall(chosen.deposit.sen) ? chosen : null;
  const kind = held ? (types.find((t) => t.id === held.deposit.method)?.kind ?? legacyKindOf(held.deposit.method)) : null;
  // A bill the deposit covers whole is paid by the deposit alone, recorded under the way the deposit was paid.
  const coveredBy = held && priceCart({ ...cart, paymentMethod: held.deposit.method, paymentKind: kind! }, ctx).totalSen <= held.deposit.sen
    ? held.deposit.method
    : null;

  return { deposits, held, coveredBy, tooSmall, choose };
}
