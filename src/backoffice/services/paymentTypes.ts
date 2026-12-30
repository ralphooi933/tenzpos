import { cleanPaymentName, legacyNameOf, paymentTypeProblem, type PaymentType } from '../../domain/paymentTypes';
import type { PaymentKind } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { assertUnchanged, snapshot } from './unchanged';

const asType = (r: Row): PaymentType => ({
  id: String(r.id),
  name: String(r.name ?? ''),
  kind: String(r.kind ?? 'other') as PaymentKind,
  opensDrawer: r.opens_drawer === true,
  needsReference: r.needs_reference === true,
  active: r.active !== false,
  sortOrder: Number(r.sort_order ?? 0),
});

/**
 * Every payment type of the shop, in sort order. The members' store credit row is kept out of this list (it is
 * managed with the loyalty settings, not here); use `paymentNamer` when a name is wanted for any id.
 */
export async function loadPaymentTypes(deps: BoDeps): Promise<PaymentType[]> {
  const rows = await selectAll(deps.gw, 'payment_types', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] });
  return rows.map(asType).filter((t) => t.kind !== 'store_credit');
}

/** The name a payment id shows: the type's own name, or what the old fixed list called it. */
export function paymentNamer(types: readonly PaymentType[]): (id: string) => string {
  const byId = new Map(types.map((t) => [t.id, t.name]));
  return (id) => byId.get(id) ?? legacyNameOf(id);
}

export interface PaymentTypeInput {
  id?: string;
  name: string;
  /** Fixed once the type exists. */
  kind: PaymentKind;
  opensDrawer: boolean;
  needsReference: boolean;
  active: boolean;
  sortOrder: number;
  /** The type as the screen showed it. */
  was?: PaymentType;
}

/** Adds a payment type, or changes an existing one (never its kind). */
export async function savePaymentType(deps: BoDeps, t: PaymentTypeInput): Promise<PaymentType> {
  const all = await loadPaymentTypes(deps);
  if (t.id !== undefined && t.was) assertUnchanged(snapshot(t.was), all.find((o) => o.id === t.id), {
    ...t.was, name: cleanPaymentName(t.name), opensDrawer: t.opensDrawer, needsReference: t.needsReference, active: t.active, sortOrder: t.sortOrder,
  });
  const problem = paymentTypeProblem(t, all.filter((o) => o.id !== t.id));
  if (problem !== null) throw new ValidationError(problem);
  const fields = {
    name: cleanPaymentName(t.name),
    opens_drawer: t.opensDrawer,
    needs_reference: t.needsReference,
    active: t.active,
    sort_order: t.sortOrder,
    updated_at: deps.now().toISOString(),
  };
  try {
    if (t.id !== undefined) {
      const existing = all.find((o) => o.id === t.id);
      if (!existing) throw new ValidationError('Payment type not found');
      const [row] = await deps.gw.update('payment_types', fields, [{ col: 'id', op: 'eq', value: t.id }]);
      return asType(row!);
    }
    const [row] = await deps.gw.insert('payment_types', [{ id: deps.newId(), kind: t.kind, ...fields }]);
    return asType(row!);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(e.reason);
    if (e instanceof GatewayError && e.kind === 'constraint') throw new ValidationError('Another payment type has this name');
    throw e;
  }
}
