import { LEGACY_PAYMENT_TYPES, STORE_CREDIT_TYPE, legacyKindOf, type PaymentKind, type PaymentType } from '../../domain';
import type { Deps } from './deps';

/*
 * These helpers are called from inside the sale, refund and shift transactions. They stay plain Dexie promise chains
 * (no `async` functions): every native async function between a Dexie call and the end of its transaction is an extra hop
 * Dexie has to track, and too many of them let the transaction commit early (see sync/actions.ts).
 */

/**
 * The shop's payment types as this tablet has them. A tablet that has not pulled any yet (a fresh install, or a pull that
 * has not arrived) has the four every shop began with, so selling and old receipts keep working.
 */
export function listPaymentTypes(deps: Deps): Promise<PaymentType[]> {
  return deps.db.paymentTypes
    .toArray()
    .then((rows) => (rows.length > 0 ? rows : LEGACY_PAYMENT_TYPES.map((t) => ({ ...t }))));
}

/** One type by id, or undefined when the shop has no such type. Store credit is always known. */
export function findPaymentType(deps: Deps, id: string): Promise<PaymentType | undefined> {
  return listPaymentTypes(deps).then(
    (types) => types.find((t) => t.id === id) ?? (id === STORE_CREDIT_TYPE.id ? { ...STORE_CREDIT_TYPE } : undefined),
  );
}

/** The kind of a payment id as stored on a sale: the type's own, else what the old fixed ids meant. */
export function paymentKindOf(deps: Deps, id: string): Promise<PaymentKind> {
  return findPaymentType(deps, id).then((t) => t?.kind ?? legacyKindOf(id));
}
