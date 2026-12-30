import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  effectiveOrderType,
  formatRM,
  maxRedeemablePoints,
  ORDER_TYPES,
  withoutServiceCharge,
  type OrderType,
  MAX_LINE_QTY,
  pointsValueSen,
  priceCart,
  type CartAddon,
  type CartInput,
  type CartLineInput,
  type ManualDiscount,
  type PricedCart,
  type PricingContext,
  type PricingError,
  type PricingErrorCode,
} from '../../domain';
import { loadPricingContext } from '../services/catalog';
import { loadLoyalty, memberView, type MemberView } from '../services/members';
import type { DiscountApproval } from '../services/permissions';
import { useDeps } from './DepsContext';
import { ROUND_CART_KEY } from './roundDraft';

const DRAFT_KEY = 'cartDraft';
const REFRESH_MS = 60_000;

export const EMPTY_CART: CartInput = { lines: [], cartManualDiscount: null, voucherCode: null, paymentMethod: null };

const MESSAGES: Record<PricingErrorCode, string> = {
  VOUCHER_NOT_FOUND: 'Voucher code not found',
  VOUCHER_INACTIVE: 'Voucher is switched off',
  VOUCHER_EXPIRED: 'Voucher has expired',
  VOUCHER_USED_UP: 'Voucher already used',
  VOUCHER_MIN_SPEND: 'Spend more to use this voucher', // only used when minSpendSen is missing
  VOUCHER_ITEM_NOT_IN_CART: 'Add the free item to the cart first',
  MANUAL_REASON_REQUIRED: 'Enter a reason for the discount',
  UNKNOWN_VARIANT: 'Item no longer available',
  BAD_QTY: 'Check the quantity (1–999)',
  BAD_ADDON: 'An add-on on this line is not valid. Remove the line and add it again',
  VOUCHER_INVALID: "This voucher isn't set up correctly — ask the owner",
  DUPLICATE_LINE: 'Duplicate cart line',
  WEIGHT_REQUIRED: 'Enter the weight',
  BAD_WEIGHT: 'Check the weight (1 g to 100 kg)',
  PRICE_REQUIRED: 'Enter the price',
  BAD_PRICE: 'Check the price',
  PRICE_BELOW_MIN: 'Price is below the minimum',
  PRICE_ABOVE_MAX: 'Price is above the maximum',
  QTY_BELOW_MIN: 'Below the minimum quantity for this item',
  QTY_ABOVE_MAX: 'Above the maximum quantity for this item',
};

export function pricingErrorMessage(e: Pick<PricingError, 'code' | 'minSpendSen'> & { limit?: number }): string {
  if (e.code === 'VOUCHER_MIN_SPEND' && e.minSpendSen !== undefined) {
    return `Spend at least ${formatRM(e.minSpendSen)} to use this voucher`;
  }
  if (e.limit !== undefined) {
    if (e.code === 'PRICE_BELOW_MIN') return `Price must be at least ${formatRM(e.limit)}`;
    if (e.code === 'PRICE_ABOVE_MAX') return `Price must be at most ${formatRM(e.limit)}`;
    if (e.code === 'QTY_BELOW_MIN') return `Minimum ${e.limit} per bill for this item`;
    if (e.code === 'QTY_ABOVE_MAX') return `Maximum ${e.limit} per bill for this item`;
  }
  return MESSAGES[e.code];
}

function isManual(d: unknown): d is ManualDiscount {
  if (typeof d !== 'object' || d === null) return false;
  const m = d as Record<string, unknown>;
  if (typeof m.reason !== 'string') return false;
  if (m.kind === 'percent') return Number.isInteger(m.bp);
  if (m.kind === 'amount') return Number.isInteger(m.sen);
  return false;
}

function parseAddons(raw: unknown): CartAddon[] {
  if (!Array.isArray(raw)) return [];
  const out: CartAddon[] = [];
  for (const a of raw as Array<Record<string, unknown>>) {
    if (typeof a?.addonId === 'string' && typeof a.name === 'string' && Number.isInteger(a.priceSen) && (a.priceSen as number) >= 0) {
      out.push({ addonId: a.addonId, name: a.name, priceSen: a.priceSen as number });
    }
  }
  return out;
}

/** Same set of add-ons, whatever the order. */
export const sameAddons = (a: CartAddon[] | undefined, b: CartAddon[] | undefined): boolean => {
  const x = (a ?? []).map((i) => i.addonId).sort();
  const y = (b ?? []).map((i) => i.addonId).sort();
  return x.length === y.length && x.every((id, i) => id === y[i]);
};

interface Draft {
  cart: CartInput;
  /** The requestId of the payment started for this cart, so a reload reuses it (never two sales). */
  requestId: string | null;
  /** The member on the sale and the points they chose to redeem. */
  member: { memberId: string; redeemPoints: number } | null;
  /** Who gave the manual discount in this cart, and the manager's approval if one was needed. */
  discount: DiscountOwner | null;
}

export interface DiscountOwner {
  by: string;
  approval: DiscountApproval | null;
}

function parseDiscount(d: Record<string, unknown>): DiscountOwner | null {
  if (typeof d.discountBy !== 'string') return null;
  const a = d.discountApproval as Partial<DiscountApproval> | null | undefined;
  const approval = a && typeof a.by === 'string' && typeof a.pct === 'number' ? { by: a.by, pct: a.pct, signed: a.signed === true } : null;
  return { by: d.discountBy, approval };
}

export const hasManualDiscount = (c: CartInput): boolean => c.cartManualDiscount !== null || c.lines.some((l) => l.manualDiscount !== null);

const EMPTY_DRAFT: Draft = { cart: EMPTY_CART, requestId: null, member: null, discount: null };

/** Restores a draft written by this hook; anything malformed gives an empty cart. */
function parseDraft(raw: string | null): Draft {
  if (!raw) return EMPTY_DRAFT;
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    if (!Array.isArray(d.lines)) return EMPTY_DRAFT;
    const lines: CartLineInput[] = [];
    for (const l of d.lines as Array<Record<string, unknown>>) {
      if (typeof l?.lineId !== 'string' || typeof l.variantId !== 'string' || !Number.isInteger(l.qty)) continue;
      lines.push({
        lineId: l.lineId,
        variantId: l.variantId,
        qty: l.qty as number,
        manualDiscount: isManual(l.manualDiscount) ? l.manualDiscount : null,
        ...(Number.isInteger(l.openPriceSen) ? { openPriceSen: l.openPriceSen as number } : {}),
        ...(Number.isInteger(l.weightG) ? { weightG: l.weightG as number } : {}),
        ...(parseAddons(l.addons).length > 0 ? { addons: parseAddons(l.addons) } : {}),
      });
    }
    return {
      cart: {
        lines,
        cartManualDiscount: isManual(d.cartManualDiscount) ? d.cartManualDiscount : null,
        voucherCode: typeof d.voucherCode === 'string' ? d.voucherCode : null,
        paymentMethod: null,
        ...(ORDER_TYPES.includes(d.orderType as OrderType) ? { orderType: d.orderType as OrderType } : {}),
      },
      requestId: typeof d.requestId === 'string' && d.requestId !== '' ? d.requestId : null,
      member:
        typeof d.memberId === 'string' && d.memberId !== ''
          ? { memberId: d.memberId, redeemPoints: Number.isInteger(d.redeemPoints) && (d.redeemPoints as number) > 0 ? (d.redeemPoints as number) : 0 }
          : null,
      discount: parseDiscount(d),
    };
  } catch {
    return EMPTY_DRAFT;
  }
}

function readDraft(key: string): Draft {
  try {
    return parseDraft(sessionStorage.getItem(key));
  } catch {
    return EMPTY_DRAFT;
  }
}

function writeDraft(key: string, { cart, requestId, member, discount }: Draft): void {
  try {
    if (cart.lines.length === 0 && cart.cartManualDiscount === null && cart.voucherCode === null && member === null) {
      sessionStorage.removeItem(key);
    } else {
      const owner = discount && hasManualDiscount(cart) ? { discountBy: discount.by, discountApproval: discount.approval } : {};
      sessionStorage.setItem(key, JSON.stringify({ ...cart, requestId, ...(member ? member : {}), ...owner }));
    }
  } catch {
    // Storage blocked or full: the draft just won't survive a reload.
  }
}

const clampQty = (q: number): number => Math.max(1, Math.min(MAX_LINE_QTY, Math.trunc(q)));

export interface UseCart {
  cart: CartInput;
  /** undefined until the pricing context has loaded. */
  ctx: PricingContext | undefined;
  priced: PricedCart | undefined;
  /**
   * Adds `qty` (default 1) of a variant with the picked add-ons; merges into a line with the same variant and add-ons.
   * An open-price line (`openPriceSen`) or a weighed line (`weightG`) is its own line each time: two weighings never merge.
   */
  add(variantId: string, opts?: { addons?: CartAddon[]; qty?: number; openPriceSen?: number; weightG?: number }): void;
  setQty(lineId: string, qty: number): void;
  remove(lineId: string): void;
  setLineManual(lineId: string, d: ManualDiscount | null): void;
  setCartManual(d: ManualDiscount | null): void;
  /** Who gave the manual discount now in the cart (null: nobody yet). */
  discountOwner: DiscountOwner | null;
  setDiscountOwner(owner: DiscountOwner | null): void;
  /** Takes every manual discount off the cart. */
  dropDiscounts(): void;
  setVoucher(code: string | null): void;
  setOrderType(orderType: OrderType): void;
  /** The order type the cart will be sold as. */
  orderType: OrderType;
  /** Puts a member on the sale (or takes them off with null); their points choice starts at 0. */
  setMember(memberId: string | null): void;
  /** The points to redeem on this sale, 0 for none. Shrinks by itself when the bill gets smaller. */
  setRedeemPoints(points: number): void;
  /** The member on the sale with their balances; null = none, undefined while loading. */
  member: MemberView | null | undefined;
  /** The most points that can be redeemed on the bill as it is now (0 when loyalty is off or the bill is too small). */
  maxRedeemPoints: number;
  clear(): void;
  /** The requestId for this cart's payment, created on first use and kept in the draft until clear(). */
  paymentRequestId: string | null;
  beginPayment(): string;
}

/** `preorder`: the cart is being taken as a pre-order, so it is takeaway with no service charge. */
export function useCart(preorder = false, scratch = false): UseCart {
  const deps = useDeps();
  // `scratch`: a cart of its own (a table round), kept apart from the counter's draft.
  const key = scratch ? ROUND_CART_KEY : DRAFT_KEY;
  const [initial] = useState(() => readDraft(key));
  const [baseCart, setCart] = useState<CartInput>(initial.cart);
  const [memberSel, setMemberSel] = useState(initial.member);
  const [discountOwner, setDiscountOwner] = useState(initial.discount);
  const [paymentRequestId, setPaymentRequestId] = useState<string | null>(initial.requestId);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    writeDraft(key, { cart: baseCart, requestId: paymentRequestId, member: memberSel, discount: discountOwner });
  }, [key, baseCart, paymentRequestId, memberSel, discountOwner]);

  // A restored draft whose sale already committed (reload before the cleared draft was saved) is done.
  useEffect(() => {
    const id = initial.requestId;
    if (id === null) return;
    let live = true;
    void deps.db.sales
      .where('requestId')
      .equals(id)
      .first()
      .then((sale) => {
        if (!live || !sale) return;
        setCart(EMPTY_CART);
        setMemberSel(null);
        setPaymentRequestId((cur) => (cur === id ? null : cur));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [deps, initial]);

  // Re-load each minute so time-window promotions start and stop on their own.
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, []);
  // useLiveQuery also re-fires when catalog, promotion, voucher or sales tables change.
  const loaded = useLiveQuery(() => loadPricingContext(deps), [deps, tick]);
  const ctx = useMemo(() => {
    // A table round is checked against its limits when sent, together with what is already on the order.
    if (loaded && scratch) return { ...loaded, itemLimits: {} };
    return loaded && preorder ? withoutServiceCharge(loaded) : loaded;
  }, [loaded, preorder, scratch]);
  const orderType = preorder ? 'takeaway' : effectiveOrderType(baseCart.orderType, ctx?.orderTypes);
  const memberId = memberSel?.memberId ?? null;
  const memberFound = useLiveQuery(() => (memberId === null ? Promise.resolve(null) : memberView(deps, memberId)), [deps, memberId]);
  const loyalty = useLiveQuery(() => loadLoyalty(deps), [deps]);
  // The bill the points would come off: after promotions, voucher and manual discounts, before SST.
  const base = ctx ? priceCart({ ...baseCart, pointsDiscountSen: 0 }, ctx) : undefined;
  const maxRedeemPoints =
    base && loyalty && memberFound ? maxRedeemablePoints(memberFound.pointsAvailable, base.totalBeforeRoundingSen - base.sstSen - (base.serviceChargeSen ?? 0), loyalty.settings) : 0;
  const redeemPoints = memberSel ? (memberSel.redeemPoints > maxRedeemPoints ? maxRedeemPoints : memberSel.redeemPoints) : 0;
  const cart = useMemo<CartInput>(() => {
    // Absent means takeaway, so a takeaway cart carries no order type.
    const { orderType: _asked, ...rest } = baseCart;
    // A scratch cart is a table round, which takes no promotions yet.
    const typed: CartInput = { ...(orderType === 'takeaway' ? rest : { ...rest, orderType }), ...(scratch ? { noPromotions: true } : {}) };
    return memberId === null
      ? typed
      : {
          ...typed,
          memberId,
          redeemPoints,
          pointsDiscountSen: redeemPoints > 0 && loyalty ? pointsValueSen(redeemPoints, loyalty.settings) : 0,
        };
  }, [baseCart, orderType, memberId, redeemPoints, loyalty, scratch]);
  const priced = ctx ? priceCart(cart, ctx) : undefined;

  const add = useCallback(
    (variantId: string, opts?: { addons?: CartAddon[]; qty?: number; openPriceSen?: number; weightG?: number }) => {
      const addons = opts?.addons ?? [];
      const weighed = opts?.weightG !== undefined;
      const qty = weighed ? 1 : clampQty(opts?.qty ?? 1);
      const typed = {
        ...(opts?.openPriceSen !== undefined ? { openPriceSen: opts.openPriceSen } : {}),
        ...(weighed ? { weightG: opts!.weightG } : {}),
      };
      // Made outside the updater so StrictMode's double call can't change it; unused when the line exists.
      const lineId = deps.newId();
      setCart((c) => {
        const existing =
          opts?.openPriceSen !== undefined || weighed
            ? undefined
            : c.lines.find(
                (l) =>
                  l.variantId === variantId && l.manualDiscount === null && sameAddons(l.addons, addons) &&
                  l.openPriceSen === undefined && l.weightG === undefined,
              );
        if (existing) {
          return {
            ...c,
            lines: c.lines.map((l) => (l === existing ? { ...l, qty: clampQty(l.qty + qty) } : l)),
          };
        }
        return {
          ...c,
          lines: [...c.lines, { lineId, variantId, qty, manualDiscount: null, ...typed, ...(addons.length > 0 ? { addons } : {}) }],
        };
      });
    },
    [deps],
  );
  const setQty = useCallback(
    (lineId: string, qty: number) =>
      // A weighed line is one weighing: its quantity is always 1 (remove it and weigh again to change it).
      setCart((c) => ({
        ...c,
        lines: c.lines.map((l) => (l.lineId === lineId && l.weightG === undefined ? { ...l, qty: clampQty(qty) } : l)),
      })),
    [],
  );
  const remove = useCallback(
    (lineId: string) =>
      setCart((c) => {
        const lines = c.lines.filter((l) => l.lineId !== lineId);
        // The bill's discount goes with its last line, not to the next customer.
        return lines.length === 0 ? { ...c, lines, cartManualDiscount: null } : { ...c, lines };
      }),
    [],
  );
  const setLineManual = useCallback(
    (lineId: string, d: ManualDiscount | null) =>
      setCart((c) => ({ ...c, lines: c.lines.map((l) => (l.lineId === lineId ? { ...l, manualDiscount: d } : l)) })),
    [],
  );
  const setOrderType = useCallback((t: OrderType) => setCart((c) => ({ ...c, orderType: t })), []);
  const setCartManual = useCallback((d: ManualDiscount | null) => setCart((c) => ({ ...c, cartManualDiscount: d })), []);
  const dropDiscounts = useCallback(() => {
    setCart((c) => ({ ...c, cartManualDiscount: null, lines: c.lines.map((l) => ({ ...l, manualDiscount: null })) }));
    setDiscountOwner(null);
  }, []);
  const setVoucher = useCallback((code: string | null) => {
    const trimmed = code?.trim() ?? '';
    setCart((c) => ({ ...c, voucherCode: trimmed === '' ? null : trimmed }));
  }, []);
  const setMember = useCallback((id: string | null) => setMemberSel(id === null ? null : { memberId: id, redeemPoints: 0 }), []);
  const setRedeemPoints = useCallback(
    (points: number) => setMemberSel((m) => (m ? { ...m, redeemPoints: Math.max(0, Math.trunc(points)) } : m)),
    [],
  );
  const clear = useCallback(() => {
    setCart(EMPTY_CART);
    setMemberSel(null);
    setPaymentRequestId(null);
    setDiscountOwner(null);
  }, []);
  const beginPayment = useCallback((): string => {
    if (paymentRequestId !== null) return paymentRequestId;
    const id = deps.newId();
    setPaymentRequestId(id);
    return id;
  }, [deps, paymentRequestId]);

  return {
    cart,
    ctx,
    priced,
    add,
    setQty,
    remove,
    setLineManual,
    setCartManual,
    discountOwner,
    setDiscountOwner,
    dropDiscounts,
    setVoucher,
    setOrderType,
    orderType,
    setMember,
    setRedeemPoints,
    member: memberId === null ? null : memberFound,
    maxRedeemPoints,
    clear,
    paymentRequestId,
    beginPayment,
  };
}
