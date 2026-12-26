import type { PaymentKind } from './types';

/** A shop's payment type (payment_types row). */
export interface PaymentType {
  id: string;
  name: string;
  kind: PaymentKind;
  /** Pressing Complete on a sale paid with it kicks the cash drawer (when the printer option is on). */
  opensDrawer: boolean;
  /** The cashier is asked for a reference (approval code, transaction id) before completing. */
  needsReference: boolean;
  active: boolean;
  sortOrder: number;
  /** The seller's own payment QR image (Event edition): shown to the customer at checkout. */
  qrImageUrl?: string | null;
}

/** The kinds a shop owner can pick. 'store_credit' exists in the model but is offered by the members build. */
export const PAYMENT_KINDS: readonly PaymentKind[] = ['cash', 'card', 'ewallet', 'bank_transfer', 'other'];

export const PAYMENT_KIND_LABELS: Record<PaymentKind, string> = {
  cash: 'Cash',
  card: 'Card',
  ewallet: 'E-wallet',
  bank_transfer: 'Bank transfer',
  other: 'Other',
  store_credit: 'Store credit',
};

export const PAYMENT_NAME_MAX = 30;

/** The four types every shop began with: same ids as the old fixed list, so old sales still resolve. */
export const LEGACY_PAYMENT_TYPES: readonly PaymentType[] = [
  { id: 'cash', name: 'Cash', kind: 'cash', opensDrawer: true, needsReference: false, active: true, sortOrder: 1 },
  { id: 'duitnow', name: 'DuitNow', kind: 'ewallet', opensDrawer: false, needsReference: false, active: true, sortOrder: 2 },
  { id: 'tng', name: "Touch 'n Go", kind: 'ewallet', opensDrawer: false, needsReference: false, active: true, sortOrder: 3 },
  { id: 'card', name: 'Card', kind: 'card', opensDrawer: false, needsReference: false, active: true, sortOrder: 4 },
];

/** The member's store credit, as a payment type: not in a shop's list, offered at the counter when a member can cover the sale. */
export const STORE_CREDIT_TYPE: PaymentType = {
  id: 'credit', name: 'Store credit', kind: 'store_credit', opensDrawer: false, needsReference: false, active: true, sortOrder: 99,
};

/**
 * The kind of a payment id when only the id is known (a sale or refund stored before kinds existed, or a cart that
 * names just the id): the old fixed ids keep their meaning, an unknown id is 'other'.
 */
export function legacyKindOf(id: string): PaymentKind {
  return id === STORE_CREDIT_TYPE.id ? 'store_credit' : (LEGACY_PAYMENT_TYPES.find((t) => t.id === id)?.kind ?? 'other');
}

/** What the old fixed list called its four ids. Used only where a type's own name is not at hand (a record from before types existed). */
const LEGACY_LABELS: Record<string, string> = { cash: 'Cash', duitnow: 'DuitNow QR', tng: 'E-wallet', card: 'Card', credit: 'Store credit', deposit: 'Deposit' };

/** The name a payment id shows when its type row is not at hand. */
export function legacyNameOf(id: string): string {
  return LEGACY_LABELS[id] ?? id;
}

/** The list the counter offers: active types, in sort order (then name). */
export function activePaymentTypes(types: readonly PaymentType[]): PaymentType[] {
  return types.filter((t) => t.active).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}

/** A name as it is stored and compared: trimmed, every run of whitespace one space. */
export const cleanPaymentName = (name: string): string => name.replace(/\s+/g, ' ').trim();

/** The first problem with a payment type the owner is saving, or null. `others` are the shop's other types. */
export function paymentTypeProblem(
  t: Pick<PaymentType, 'name' | 'kind' | 'sortOrder'>,
  others: readonly Pick<PaymentType, 'name'>[],
): string | null {
  const name = cleanPaymentName(t.name);
  if (name === '') return 'Name is required';
  if (name.length > PAYMENT_NAME_MAX) return `Name: ${PAYMENT_NAME_MAX} characters at most`;
  if (!PAYMENT_KINDS.includes(t.kind)) return 'Choose a kind';
  if (!Number.isInteger(t.sortOrder)) return 'Sort order must be a whole number';
  if (others.some((o) => cleanPaymentName(o.name).toLowerCase() === name.toLowerCase())) return 'Another payment type has this name';
  return null;
}
